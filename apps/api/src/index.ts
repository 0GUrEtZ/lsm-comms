import { createHash } from "node:crypto";
import compress from "@fastify/compress";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { db, pool } from "./db/index.js";
import { aiAgents } from "./db/schema.js";
import { env } from "./env.js";
import { attachSocketServer } from "./realtime/socket.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAiConfigRoutes } from "./routes/ai-config.js";
import { registerAttachmentRoutes } from "./routes/attachments.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCallRoutes } from "./routes/calls.js";
import { registerConnectorRoutes } from "./routes/connector.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerDeviceRoutes } from "./routes/devices.js";
import { registerExchangeRoutes } from "./routes/exchange.js";
import { registerFolderRoutes } from "./routes/folders.js";
import { registerMediaLibraryRoutes } from "./routes/media-library.js";
import { registerMeetingRoutes } from "./routes/meetings.js";
import { registerMessengerRoutes } from "./routes/messenger.js";
import { registerPushRoutes } from "./routes/push.js";
import { registerUpdateRoutes } from "./routes/updates.js";
import { startWebhookRetryDispatcher } from "./services/ai-connector.js";
import { startScheduledMessagesDispatcher } from "./services/scheduler.js";
import { startExchangeBackgroundSync } from "./services/exchange-sync.js";

async function seedDefaultAgents(): Promise<void> {
  // 1. Встроенный ИИ-агент «Плюшкин» (apps/ai-agent)
  const plushkinUrl =
    env.PLUSHKIN_WEBHOOK_URL ??
    (process.env.NODE_ENV !== "production" ? "http://localhost:4150/v1/lsm-hook" : undefined);
  const plushkinSecret =
    env.PLUSHKIN_WEBHOOK_SECRET ??
    (process.env.NODE_ENV === "production"
      ? createHash("sha256").update(`lsm-plushkin-secret:${env.JWT_SECRET}`, "utf8").digest("hex")
      : "dev_plushkin_webhook_secret_change_me");

  if (plushkinUrl && plushkinSecret) {
    const requiredCapabilities: Array<
      "voice_listen" | "voice_speak" | "chat_read" | "chat_write" | "recording_read" | "room_control"
    > = ["voice_listen", "voice_speak", "chat_read", "chat_write", "recording_read", "room_control"];

    const existingPlushkin = await db
      .select()
      .from(aiAgents)
      .where(eq(aiAgents.slug, "plushkin"))
      .limit(1);

    if (existingPlushkin.length === 0) {
      await db.insert(aiAgents).values({
        slug: "plushkin",
        displayName: "Плюшкин (ИИ-ассистент)",
        webhookUrl: plushkinUrl,
        webhookSecret: plushkinSecret,
        capabilities: requiredCapabilities,
        defaultMode: "active_voice",
        enabled: true,
      });
    } else {
      const current = existingPlushkin[0]!;
      const missingCapability = requiredCapabilities.some(
        (cap) => !current.capabilities.includes(cap),
      );
      if (
        current.webhookUrl !== plushkinUrl ||
        current.webhookSecret !== plushkinSecret ||
        missingCapability
      ) {
        const mergedCaps = Array.from(new Set([...current.capabilities, ...requiredCapabilities]));
        await db
          .update(aiAgents)
          .set({
            webhookUrl: plushkinUrl,
            webhookSecret: plushkinSecret,
            capabilities: mergedCaps,
          })
          .where(eq(aiAgents.id, current.id));
      }
    }
  }

  // 2. Эталонный Mock AI Agent (для существующих PoC/E2E проверок коннектора)
  if (!env.MOCK_AI_AGENT_WEBHOOK_URL || !env.MOCK_AI_AGENT_WEBHOOK_SECRET) {
    return;
  }

  const existing = await db
    .select()
    .from(aiAgents)
    .where(eq(aiAgents.slug, "mock-assistant"))
    .limit(1);

  if (existing.length === 0) {
    await db.insert(aiAgents).values({
      slug: "mock-assistant",
      displayName: "ИИ-Секретарь (Mock PoC)",
      webhookUrl: env.MOCK_AI_AGENT_WEBHOOK_URL,
      webhookSecret: env.MOCK_AI_AGENT_WEBHOOK_SECRET,
      capabilities: ["voice_listen", "voice_speak", "chat_read", "chat_write", "recording_read"],
      defaultMode: "passive_notetaker",
      enabled: true,
    });
  }
}

async function main(): Promise<void> {
  const app = Fastify({
    logger: {
      serializers: {
        req(request) {
          const rawUrl = request.url ?? "";
          const redactedUrl = rawUrl.replace(/([?&]token=)[^&]*/gi, "$1[REDACTED]");
          return {
            method: request.method,
            url: redactedUrl,
            host: request.headers.host,
            remoteAddress: request.ip,
          };
        },
      },
    },
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || origin === env.WEB_URL) {
        cb(null, true);
        return;
      }
      if (process.env.NODE_ENV !== "production") {
        if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/i.test(origin)) {
          cb(null, true);
          return;
        }
      }
      cb(null, false);
    },
    credentials: true,
  });

  await app.register(compress, {
    global: true,
    threshold: 1024,
  });

  await app.register(multipart, {
    limits: {
      fileSize: 500 * 1024 * 1024,
      files: 10,
    },
  });

  app.get("/health", async () => ({
    status: "ok",
    service: "lsm-comms-api",
    revision: process.env.APP_REVISION || null,
    timestamp: new Date().toISOString(),
  }));

  await registerAuthRoutes(app);
  await registerAdminRoutes(app);
  await registerAiConfigRoutes(app);
  await registerMeetingRoutes(app);
  await registerMessengerRoutes(app);
  await registerFolderRoutes(app);
  await registerCallRoutes(app);
  await registerMediaLibraryRoutes(app);
  await registerConversationRoutes(app);
  await registerDeviceRoutes(app);
  await registerAttachmentRoutes(app);
  await registerConnectorRoutes(app);
  await registerExchangeRoutes(app);
  await registerPushRoutes(app);
  await registerUpdateRoutes(app);

  const io = attachSocketServer(app.server);
  startScheduledMessagesDispatcher();
  startWebhookRetryDispatcher();
  startExchangeBackgroundSync();

  try {
    await seedDefaultAgents();
  } catch (err) {
    app.log.warn(
      { err },
      "Skipping default AI agents seed (run `pnpm db:push` after PostgreSQL starts)",
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Shutting down LSM.Comms API...");

    const forceTimer = setTimeout(() => {
      app.log.error("Graceful shutdown timed out, forcing exit");
      process.exit(1);
    }, 10_000);
    forceTimer.unref?.();

    try {
      await io.close();
    } catch (err) {
      app.log.warn({ err }, "Error closing Socket.IO server");
    }

    try {
      await app.close();
    } catch (err) {
      app.log.warn({ err }, "Error closing Fastify app");
    }

    try {
      await pool.end();
    } catch (err) {
      app.log.warn({ err }, "Error closing PostgreSQL pool");
    }

    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  await app.listen({ port: env.PORT, host: "0.0.0.0" });
  app.log.info(`LSM.Comms API listening on http://localhost:${env.PORT}`);
}

main().catch((err) => {
  console.error("Failed to start LSM.Comms API:", err);
  process.exit(1);
});
