import { config } from "dotenv";
import path from "node:path";
import Fastify from "fastify";
import type {
  AgentCallEndedWebhook,
  AgentRecordingReadyWebhook,
  AgentSessionRequestedWebhook,
  AgentSessionTerminatedWebhook,
} from "@lsm/shared";
import { LSM_SIGNATURE_HEADER, verifyWebhookSignature } from "@lsm/shared/crypto";

config({ path: path.resolve(import.meta.dirname, "../../../.env") });

const PORT = Number(process.env.MOCK_AI_AGENT_PORT ?? 4100);
const WEBHOOK_SECRET =
  process.env.MOCK_AI_AGENT_WEBHOOK_SECRET ?? "dev_ai_webhook_secret_change_me";

interface ActiveSession {
  sessionId: string;
  meetingId: string;
  conversationId: string;
  apiBaseUrl: string;
  bearerToken: string;
  livekitRoomName: string;
  mode: string;
  createdAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, ActiveSession>();
const receivedEvents: Array<{
  receivedAt: string;
  event: string;
  payload: Record<string, unknown>;
}> = [];
let remainingSimulatedFailures = 0;

const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions.entries()) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      if (session.timer) clearTimeout(session.timer);
      sessions.delete(id);
    }
  }
}, 5 * 60 * 1000);
cleanupInterval.unref?.();

async function postConnectorStatus(
  session: ActiveSession,
  status: "joining" | "listening" | "summarizing" | "disconnected",
  detail?: string,
) {
  const res = await fetch(`${session.apiBaseUrl}/sessions/${session.sessionId}/status`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${session.bearerToken}`,
    },
    body: JSON.stringify({ status, detail }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Connector status HTTP ${res.status}`);
  }
}

async function postConnectorMessage(
  session: ActiveSession,
  content: string,
  type: "text" | "ai_summary" = "text",
) {
  const res = await fetch(`${session.apiBaseUrl}/conversations/${session.conversationId}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${session.bearerToken}`,
    },
    body: JSON.stringify({ content, type }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Connector message HTTP ${res.status}`);
  }
}

async function main() {
  const app = Fastify({ logger: true });

  // Сохраняем rawBody для строгой проверки HMAC-SHA256 подписи
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    done(null, body);
  });

  app.get("/health", async () => ({
    status: "ok",
    service: "lsm-mock-ai-agent",
    activeSessions: sessions.size,
    receivedEventsCount: receivedEvents.length,
  }));

  app.get("/debug/events", async () => ({
    events: receivedEvents,
  }));

  app.post("/debug/fail-next", async (request) => {
    const rawBody = typeof request.body === "string" ? request.body : "";
    let count = 1;
    try {
      const parsed = JSON.parse(rawBody) as { count?: number };
      if (typeof parsed.count === "number" && parsed.count >= 0 && parsed.count <= 10) {
        count = Math.floor(parsed.count);
      }
    } catch {
      // default 1
    }
    remainingSimulatedFailures = count;
    return { ok: true, remainingSimulatedFailures };
  });

  app.post("/v1/lsm-hook/sessions", async (request, reply) => {
    const rawBody = typeof request.body === "string" ? request.body : "";
    const sig = request.headers[LSM_SIGNATURE_HEADER];
    const signature = Array.isArray(sig) ? sig[0] : sig;

    if (!verifyWebhookSignature(rawBody, WEBHOOK_SECRET, signature)) {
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

    const session: ActiveSession = {
      sessionId: payload.sessionId,
      meetingId: payload.meetingId,
      conversationId: payload.conversationId,
      apiBaseUrl: payload.api.baseUrl,
      bearerToken: payload.api.bearerToken,
      livekitRoomName: payload.livekit.roomName,
      mode: payload.mode,
      createdAt: Date.now(),
    };
    sessions.set(session.sessionId, session);

    app.log.info(
      {
        sessionId: session.sessionId,
        room: payload.livekit.roomName,
        livekitUrl: payload.livekit.url,
        mode: payload.mode,
      },
      "AI Agent received session dispatch with LiveKit token + scoped Chat API token",
    );

    // Асинхронно подтверждаем подключение и пишем приветствие в персистентный чат встречи.
    // Реальный сервис ИИ-агента здесь подключится к LiveKit по payload.livekit.url + token
    // (например, через Python `livekit-agents` или Node `@livekit/rtc-node`).
    void (async () => {
      try {
        if (!sessions.has(session.sessionId)) return;
        await postConnectorStatus(session, "joining");
        await new Promise<void>((resolve) => {
          session.timer = setTimeout(resolve, 400);
        });
        if (!sessions.has(session.sessionId)) return;
        await postConnectorStatus(session, "listening", "Connected via AI Agent Connector v1");
        if (!sessions.has(session.sessionId)) return;
        await postConnectorMessage(
          session,
          `Привет! Я подключился к комнате \`${session.livekitRoomName}\` через AI Agent Connector v1 (режим: ${session.mode}). Готов слушать аудиопотоки участников и фиксировать итоги встречи.`,
          "text",
        );
      } catch (err) {
        app.log.error({ err }, "Failed to report agent status/message");
      }
    })();

    return reply.code(202).send({ accepted: true, sessionId: session.sessionId });
  });

  app.post("/v1/lsm-hook/events", async (request, reply) => {
    const rawBody = typeof request.body === "string" ? request.body : "";
    const sig = request.headers[LSM_SIGNATURE_HEADER];
    const signature = Array.isArray(sig) ? sig[0] : sig;

    if (!verifyWebhookSignature(rawBody, WEBHOOK_SECRET, signature)) {
      return reply.code(401).send({ error: "Invalid HMAC signature" });
    }

    if (remainingSimulatedFailures > 0) {
      remainingSimulatedFailures--;
      app.log.warn({ remainingSimulatedFailures }, "Simulating transient 503 failure for retry test");
      return reply.code(503).send({ error: "Simulated transient webhook outage" });
    }

    type EventWebhook =
      | AgentSessionTerminatedWebhook
      | AgentCallEndedWebhook
      | AgentRecordingReadyWebhook;

    let payload: EventWebhook;
    try {
      payload = JSON.parse(rawBody) as EventWebhook;
    } catch {
      return reply.code(400).send({ error: "Invalid JSON body" });
    }

    receivedEvents.unshift({
      receivedAt: new Date().toISOString(),
      event: payload.event,
      payload: payload as unknown as Record<string, unknown>,
    });
    if (receivedEvents.length > 50) {
      receivedEvents.length = 50;
    }

    if (payload.event === "agent.session.terminated") {
      const session = sessions.get(payload.sessionId);
      if (session) {
        if (session.timer) clearTimeout(session.timer);
        sessions.delete(payload.sessionId);
        void postConnectorMessage(
          session,
          "### Итоги встречи (Mock AI Summary)\n- Коннектор отработал штатно (HMAC-подпись + LiveKit token + scoped Chat API).\n- Сессия агента завершена по запросу организатора.",
          "ai_summary",
        ).catch((err) => app.log.error({ err }, "Failed to post summary"));
      }
    } else if (payload.event === "call.ended") {
      for (const [id, session] of sessions.entries()) {
        if (session.meetingId === payload.meetingId) {
          if (session.timer) clearTimeout(session.timer);
          sessions.delete(id);
        }
      }
      app.log.info(
        {
          meetingId: payload.meetingId,
          reason: payload.reason,
          durationSec: payload.durationSec,
          recordingCount: payload.recordingCount,
        },
        "AI Agent received post-meeting webhook call.ended",
      );
    } else if (payload.event === "recording.ready") {
      app.log.info(
        {
          meetingId: payload.meetingId,
          recordingId: payload.recordingId,
          mode: payload.mode,
          sizeBytes: payload.sizeBytes,
          expiresAt: payload.expiresAt,
        },
        "AI Agent received post-meeting webhook recording.ready",
      );
    }

    return reply.send({ ok: true });
  });

  await app.listen({ port: PORT, host: "0.0.0.0" });
  app.log.info(`Mock AI Agent listening on http://localhost:${PORT}`);
}

main().catch((err) => {
  console.error("Failed to start Mock AI Agent:", err);
  process.exit(1);
});
