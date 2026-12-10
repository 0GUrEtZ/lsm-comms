import { timingSafeEqual } from "node:crypto";
import { config } from "dotenv";
import path from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import {
  scaleAgentPoolSchema,
  type AgentSessionRequestedWebhook,
  type AgentWebhookPayload,
} from "@lsm/shared";
import { LSM_SIGNATURE_HEADER, verifyWebhookSignature } from "@lsm/shared/crypto";
import { getAgentSecret } from "./config-client.js";
import { PlushkinPoolSupervisor } from "./pool-supervisor.js";

config({ path: path.resolve(import.meta.dirname, "../../../.env") });

const PORT = Number(process.env.PLUSHKIN_PORT ?? 4150);

function verifyAdminHeader(request: FastifyRequest, reply: FastifyReply): boolean {
  const raw = request.headers["x-lsm-agent-secret"];
  const secret = Array.isArray(raw) ? raw[0] : raw;
  const expected = getAgentSecret();
  if (!secret || secret.length !== expected.length) {
    void reply.code(401).send({ error: "Unauthorized" });
    return false;
  }
  const ok = timingSafeEqual(Buffer.from(secret, "utf8"), Buffer.from(expected, "utf8"));
  if (!ok) {
    void reply.code(401).send({ error: "Unauthorized" });
    return false;
  }
  return true;
}

async function main() {
  const app = Fastify({ logger: true });
  const supervisor = new PlushkinPoolSupervisor();

  // Сохраняем rawBody для строгой проверки HMAC-SHA256 подписи
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    done(null, body);
  });

  app.get("/health", async () => {
    const status = supervisor.getStatus();
    return {
      status: "ok",
      service: "lsm-plushkin-ai-agent",
      poolMode: status.poolMode,
      activeWorkers: status.activeWorkers,
      activeSessions: status.totalActiveSessions,
      totalCapacity: status.totalCapacity,
      totalMemoryRssMb: status.totalMemoryRssMb,
    };
  });

  app.get("/pool/status", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    return reply.send({ pool: supervisor.getStatus() });
  });

  app.post("/pool/scale", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    let bodyObj: unknown = {};
    try {
      bodyObj = typeof request.body === "string" && request.body ? JSON.parse(request.body) : {};
    } catch {
      return reply.code(400).send({ error: "Invalid JSON body" });
    }
    const parsed = scaleAgentPoolSchema.safeParse(bodyObj);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid scale payload", details: parsed.error.flatten() });
    }
    const pool = await supervisor.handleScaleCommand(parsed.data);
    return reply.send({ ok: true, pool });
  });

  app.post("/pool/reload-config", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    supervisor.clearManualOverride();
    await supervisor.reconcilePool(true);
    return reply.send({ ok: true, pool: supervisor.getStatus() });
  });

  app.get("/debug/sessions", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    return {
      sessions: supervisor.getAllSessionsSnapshot(),
      pool: supervisor.getStatus(),
    };
  });

  app.post<{ Params: { sessionId: string } }>(
    "/debug/sessions/:sessionId/heartbeat-now",
    async (request, reply) => {
      if (!verifyAdminHeader(request, reply)) return;
      const ok = supervisor.triggerHeartbeatNow(request.params.sessionId);
      if (!ok) return reply.code(404).send({ error: "Session not found" });
      return reply.send({ ok: true });
    },
  );

  app.post("/v1/lsm-hook/sessions", async (request, reply) => {
    const rawBody = typeof request.body === "string" ? request.body : "";
    const sig = request.headers[LSM_SIGNATURE_HEADER];
    const signature = Array.isArray(sig) ? sig[0] : sig;

    if (!verifyWebhookSignature(rawBody, getAgentSecret(), signature)) {
      return reply.code(401).send({ error: "Invalid HMAC signature" });
    }

    let payload: AgentSessionRequestedWebhook;
    try {
      payload = JSON.parse(rawBody) as AgentSessionRequestedWebhook;
    } catch {
      return reply.code(400).send({ error: "Invalid JSON body" });
    }

    if (payload.event !== "agent.session.requested") {
      return reply.code(400).send({ error: "Unexpected event" });
    }

    const assigned = await supervisor.dispatchSessionRequested(payload);
    app.log.info(
      {
        sessionId: assigned.sessionId,
        workerId: assigned.workerId,
        meetingId: payload.meetingId,
        mode: payload.mode,
      },
      "Plushkin pool assigned meeting session to worker",
    );

    return reply.code(202).send({
      accepted: true,
      sessionId: assigned.sessionId,
      workerId: assigned.workerId,
    });
  });

  app.post("/v1/lsm-hook/events", async (request, reply) => {
    const rawBody = typeof request.body === "string" ? request.body : "";
    const sig = request.headers[LSM_SIGNATURE_HEADER];
    const signature = Array.isArray(sig) ? sig[0] : sig;

    if (!verifyWebhookSignature(rawBody, getAgentSecret(), signature)) {
      return reply.code(401).send({ error: "Invalid HMAC signature" });
    }

    let payload: AgentWebhookPayload;
    try {
      payload = JSON.parse(rawBody) as AgentWebhookPayload;
    } catch {
      return reply.code(400).send({ error: "Invalid JSON body" });
    }

    supervisor.dispatchEvent(payload);
    return reply.send({ ok: true });
  });

  await supervisor.start();

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    supervisor.stop();
    void app
      .close()
      .catch(() => {})
      .finally(() => {
        setTimeout(() => process.exit(0), 500).unref();
      });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await app.listen({ port: PORT, host: "0.0.0.0" });
  app.log.info(`Plushkin AI Agent Pool Supervisor listening on http://localhost:${PORT}`);
}

main().catch((err) => {
  console.error("Failed to start Plushkin AI Agent:", err);
  process.exit(1);
});
