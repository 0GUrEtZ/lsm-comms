import { timingSafeEqual } from "node:crypto";
import { config } from "dotenv";
import path from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import {
  scaleAgentPoolSchema,
  serverSttEngineSchema,
  ttsEngineSchema,
  type AgentSessionRequestedWebhook,
  type AgentWebhookPayload,
} from "@lsm/shared";
import { LSM_SIGNATURE_HEADER, verifyWebhookSignature } from "@lsm/shared/crypto";
import { getAgentSecret, getPlushkinConfig, invalidatePlushkinConfigCache } from "./config-client.js";
import { PlushkinPoolSupervisor } from "./pool-supervisor.js";
import {
  testServerStt,
  transcribeAudioChunk,
  transcribePreparedFileWithGigaAm,
  warmupServerStt,
} from "./stt/transcriber.js";
import { jiraCreateIssue } from "./tools/jira.js";
import { synthesizeLocalSpeech, warmupLocalTts } from "./tts/synthesizer.js";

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
  const app = Fastify({ logger: true, bodyLimit: 4 * 1024 * 1024 });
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
    invalidatePlushkinConfigCache();
    supervisor.clearManualOverride();
    await supervisor.reconcilePool(true);
    return reply.send({ ok: true, pool: supervisor.getStatus() });
  });

  function triggerActiveVoiceWarmup(): void {
    // Pre-warm local GigaAM STT and heavy TTS workers sequentially so CPU doesn't contend
    void getPlushkinConfig()
      .then(async (cfg) => {
        await warmupServerStt(cfg);
        await warmupLocalTts(cfg);
      })
      .catch(() => {});
  }

  app.post("/tts/preview", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    let bodyObj: {
      ttsEngine?: string;
      ttsVoice?: string;
      ttsSpeed?: number;
      ttsApiUrl?: string;
      ttsApiKey?: string;
      ttsModel?: string;
      piperModelPath?: string;
      text?: string;
      preferredFormat?: string;
      internalProxy?: boolean;
    } = {};
    try {
      bodyObj = typeof request.body === "string" && request.body ? JSON.parse(request.body) : {};
    } catch {
      return reply.code(400).send({ ok: false, error: "Invalid JSON body" });
    }

    const baseCfg = await getPlushkinConfig(!bodyObj.internalProxy);
    const parsedEngine = bodyObj.ttsEngine ? ttsEngineSchema.safeParse(bodyObj.ttsEngine) : null;
    const effectiveCfg = {
      ...baseCfg,
      ttsEngine: parsedEngine?.success ? parsedEngine.data : baseCfg.ttsEngine,
      ttsVoice: bodyObj.ttsVoice?.trim() || baseCfg.ttsVoice,
      ttsSpeed: typeof bodyObj.ttsSpeed === "number" ? bodyObj.ttsSpeed : baseCfg.ttsSpeed,
      ttsApiUrl: bodyObj.ttsApiUrl !== undefined ? bodyObj.ttsApiUrl : baseCfg.ttsApiUrl,
      ttsApiKey: bodyObj.ttsApiKey !== undefined ? bodyObj.ttsApiKey : baseCfg.ttsApiKey,
      ttsModel: bodyObj.ttsModel?.trim() || baseCfg.ttsModel,
      piperModelPath:
        bodyObj.piperModelPath !== undefined ? bodyObj.piperModelPath : baseCfg.piperModelPath,
    };

    const previewText =
      bodyObj.text?.trim() ||
      "Привет! Я Плюшкин. Голос настроен, задержки снижены, готов помочь на встрече.";
    const preferredFormat = bodyObj.preferredFormat === "wav" ? "wav" : "mp3";
    const synth = await synthesizeLocalSpeech(effectiveCfg, previewText, {
      preferredFormat,
      skipUsageTracking: true,
    });

    const resolvedVoice = synth.voiceUsed ?? effectiveCfg.ttsVoice;
    return reply.send({
      ok: true,
      ttsEngine: synth.ttsEngine,
      voice: resolvedVoice,
      voiceUsed: resolvedVoice,
      latencyMs: synth.latencyMs,
      text: synth.spokenText,
      spokenText: synth.spokenText,
      audioBase64: synth.audioBase64,
      audioMimeType: synth.audioMimeType,
    });
  });

  app.post("/stt/transcribe", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    let bodyObj: {
      audioBase64?: string;
      mimeType?: string;
      language?: string;
      filePath?: string;
      engine?: string;
      model?: string;
      internalProxy?: boolean;
    } = {};
    try {
      bodyObj = typeof request.body === "string" && request.body ? JSON.parse(request.body) : {};
    } catch {
      return reply.code(400).send({ ok: false, error: "Invalid JSON body" });
    }

    const baseCfg = await getPlushkinConfig();
    const effectiveCfg = {
      ...baseCfg,
      ...(bodyObj.internalProxy && bodyObj.engine === "gigaam_onnx"
        ? { serverSttEngine: "gigaam_onnx" as const }
        : {}),
      ...(bodyObj.model?.trim() ? { serverSttModel: bodyObj.model.trim() } : {}),
    };

    if (bodyObj.filePath && typeof bodyObj.filePath === "string") {
      const res = await transcribePreparedFileWithGigaAm(effectiveCfg, bodyObj.filePath);
      if (res.error) {
        return reply.code(502).send({
          ok: false,
          text: null,
          engine: res.engineUsed,
          model: res.modelUsed,
          latencyMs: res.latencyMs,
          error: res.error,
        });
      }
      return reply.send({
        ok: true,
        text: res.text,
        engine: res.engineUsed,
        model: res.modelUsed,
        latencyMs: res.latencyMs,
        confidence: res.confidence,
      });
    }

    if (!bodyObj.audioBase64 || typeof bodyObj.audioBase64 !== "string") {
      return reply.code(400).send({ ok: false, error: "Missing audioBase64" });
    }

    const res = await transcribeAudioChunk(effectiveCfg, {
      audioBase64: bodyObj.audioBase64,
      mimeType: bodyObj.mimeType || "audio/wav",
      language: bodyObj.language || "ru",
      skipUsageTracking: Boolean(bodyObj.internalProxy),
    });

    if (res.error) {
      return reply.code(502).send({
        ok: false,
        text: null,
        engine: res.engineUsed,
        model: res.modelUsed,
        latencyMs: res.latencyMs,
        error: res.error,
      });
    }

    return reply.send({
      ok: true,
      text: res.text,
      engine: res.engineUsed,
      model: res.modelUsed,
      latencyMs: res.latencyMs,
      confidence: res.confidence,
    });
  });

  app.post("/stt/test", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    let bodyObj: {
      serverSttEngine?: string;
      serverSttUrl?: string;
      serverSttApiKey?: string;
      serverSttModel?: string;
      whisperCppBinPath?: string;
      whisperCppModelPath?: string;
    } = {};
    try {
      bodyObj = typeof request.body === "string" && request.body ? JSON.parse(request.body) : {};
    } catch {
      return reply.code(400).send({ ok: false, error: "Invalid JSON body" });
    }

    const baseCfg = await getPlushkinConfig(true);
    const parsedEngine = bodyObj.serverSttEngine
      ? serverSttEngineSchema.safeParse(bodyObj.serverSttEngine)
      : null;
    const effectiveCfg = {
      ...baseCfg,
      serverSttEngine: parsedEngine?.success ? parsedEngine.data : baseCfg.serverSttEngine,
      serverSttUrl:
        bodyObj.serverSttUrl !== undefined ? bodyObj.serverSttUrl : baseCfg.serverSttUrl,
      serverSttApiKey:
        bodyObj.serverSttApiKey !== undefined ? bodyObj.serverSttApiKey : baseCfg.serverSttApiKey,
      serverSttModel: bodyObj.serverSttModel?.trim() || baseCfg.serverSttModel,
      whisperCppBinPath:
        bodyObj.whisperCppBinPath !== undefined
          ? bodyObj.whisperCppBinPath
          : baseCfg.whisperCppBinPath,
      whisperCppModelPath:
        bodyObj.whisperCppModelPath !== undefined
          ? bodyObj.whisperCppModelPath
          : baseCfg.whisperCppModelPath,
    };

    const result = await testServerStt(effectiveCfg);
    return reply.code(result.ok ? 200 : 502).send(result);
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

  app.post<{ Params: { sessionId: string } }>(
    "/sessions/:sessionId/catch-up",
    async (request, reply) => {
      if (!verifyAdminHeader(request, reply)) return;
      let bodyObj: {
        meetingId?: string;
        requesterName?: string;
        sinceMinutes?: number;
      } = {};
      try {
        bodyObj = typeof request.body === "string" && request.body ? JSON.parse(request.body) : {};
      } catch {
        return reply.code(400).send({ error: "Invalid JSON body" });
      }

      const catchUp = await supervisor.requestCatchUp(request.params.sessionId, {
        meetingId: typeof bodyObj.meetingId === "string" ? bodyObj.meetingId : undefined,
        requesterName: typeof bodyObj.requesterName === "string" ? bodyObj.requesterName : undefined,
        sinceMinutes:
          typeof bodyObj.sinceMinutes === "number" && Number.isFinite(bodyObj.sinceMinutes)
            ? bodyObj.sinceMinutes
            : undefined,
      });

      if (!catchUp) {
        return reply.code(404).send({ error: "Active session not found" });
      }
      return reply.send(catchUp);
    },
  );

  app.post("/tools/create-jira", async (request, reply) => {
    if (!verifyAdminHeader(request, reply)) return;
    let bodyObj: {
      meetingId?: string;
      actionItemId?: string;
      summary?: string;
      description?: string;
      projectKey?: string;
      issueType?: string;
    } = {};
    try {
      bodyObj = typeof request.body === "string" && request.body ? JSON.parse(request.body) : {};
    } catch {
      return reply.code(400).send({ ok: false, error: "Invalid JSON body" });
    }

    const summary = typeof bodyObj.summary === "string" ? bodyObj.summary.trim() : "";
    if (!summary) {
      return reply.code(400).send({ ok: false, error: "Missing summary" });
    }

    const cfg = await getPlushkinConfig(true);
    const result = await jiraCreateIssue(cfg, {
      summary,
      description: typeof bodyObj.description === "string" ? bodyObj.description : undefined,
      projectKey: typeof bodyObj.projectKey === "string" ? bodyObj.projectKey : undefined,
      issueType: typeof bodyObj.issueType === "string" ? bodyObj.issueType : undefined,
    });

    if (!result.ok) {
      return reply.code(502).send(result);
    }

    return reply.send({
      ok: true,
      key: result.key,
      jiraKey: result.key,
      url: result.url,
      jiraUrl: result.url,
      summary: result.summary,
    });
  });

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
    if (payload.mode === "active_voice") {
      triggerActiveVoiceWarmup();
    }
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
    if (payload.event === "agent.mode.changed" && payload.mode === "active_voice") {
      triggerActiveVoiceWarmup();
    }
    return reply.send({ ok: true });
  });

  await supervisor.start();

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.allSettled([
      supervisor.stopAndDrain(2_500),
      app.close().catch(() => {}),
    ]).finally(() => {
      process.exit(0);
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
