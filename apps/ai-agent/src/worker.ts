import { config } from "dotenv";
import path from "node:path";
import type {
  AgentSessionRequestedWebhook,
  AgentWebhookPayload,
  AgentWorkerMeetingDTO,
} from "@lsm/shared";
import { getPlushkinConfig, invalidatePlushkinConfigCache } from "./config-client.js";
import {
  getActiveSessionsSnapshot,
  handleCallEnded,
  handleFloorUpdated,
  handleModeChanged,
  handleSessionRequested,
  handleSessionTerminated,
  handleTranscriptUtterance,
  triggerManualHeartbeatForSession,
} from "./session-manager.js";
import { processRecordingReadyWebhook } from "./stt/postprocess.js";

config({ path: path.resolve(import.meta.dirname, "../../../.env") });

const WORKER_ID = process.env.PLUSHKIN_WORKER_ID || `worker-${process.pid}`;
let totalHandledSessions = 0;
let startingSessions = 0;
let activePostProcessJobs = 0;
let isDraining = false;

export type SupervisorToWorkerMsg =
  | { type: "session_requested"; reqId: string; payload: AgentSessionRequestedWebhook }
  | { type: "webhook_event"; payload: AgentWebhookPayload }
  | { type: "heartbeat_now"; sessionId: string }
  | { type: "reload_config" }
  | { type: "drain" }
  | { type: "shutdown" };

export type WorkerToSupervisorMsg =
  | { type: "ready"; workerId: string; pid: number }
  | { type: "session_ack"; reqId: string; ok: boolean; error?: string }
  | {
      type: "stats";
      workerId: string;
      pid: number;
      draining: boolean;
      activeSessions: number;
      activePostProcessJobs: number;
      memoryRssMb: number;
      uptimeSec: number;
      totalHandledSessions: number;
      meetings: AgentWorkerMeetingDTO[];
    };

function sendToSupervisor(msg: WorkerToSupervisorMsg): void {
  if (typeof process.send === "function") {
    process.send(msg);
  }
}

function reportStats(): void {
  const snapshot = getActiveSessionsSnapshot();
  const meetings: AgentWorkerMeetingDTO[] = snapshot.map((s) => ({
    sessionId: s.sessionId,
    meetingId: s.meetingId,
    mode: s.mode,
    status: s.status,
    utterances: s.utterances,
    heartbeatTick: s.heartbeatTick,
    toolCallsCount: s.toolCallsCount,
  }));

  sendToSupervisor({
    type: "stats",
    workerId: WORKER_ID,
    pid: process.pid,
    draining: isDraining,
    activeSessions: meetings.length + startingSessions,
    activePostProcessJobs,
    memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    uptimeSec: Math.round(process.uptime()),
    totalHandledSessions,
    meetings,
  });

  if (isDraining && meetings.length === 0 && startingSessions === 0 && activePostProcessJobs === 0) {
    process.exit(0);
  }
}

const statsTimer = setInterval(reportStats, 2_000);
statsTimer.unref?.();

process.on("message", async (msg: SupervisorToWorkerMsg) => {
  if (!msg || typeof msg !== "object") return;

  try {
    switch (msg.type) {
      case "session_requested": {
        totalHandledSessions++;
        startingSessions++;
        try {
          await handleSessionRequested(msg.payload);
        } finally {
          startingSessions = Math.max(0, startingSessions - 1);
        }
        sendToSupervisor({ type: "session_ack", reqId: msg.reqId, ok: true });
        reportStats();
        break;
      }
      case "webhook_event": {
        const payload = msg.payload;
        switch (payload.event) {
          case "transcript.utterance":
            await handleTranscriptUtterance(payload);
            break;
          case "room.floor_updated":
            await handleFloorUpdated(payload);
            break;
          case "agent.mode.changed":
            await handleModeChanged(payload);
            break;
          case "agent.session.terminated":
            await handleSessionTerminated(payload);
            reportStats();
            break;
          case "call.ended":
            await handleCallEnded(payload);
            reportStats();
            break;
          case "recording.ready":
            activePostProcessJobs++;
            reportStats();
            void processRecordingReadyWebhook(payload)
              .catch((err) => console.error(`[${WORKER_ID}] recording.ready failed:`, err))
              .finally(() => {
                activePostProcessJobs = Math.max(0, activePostProcessJobs - 1);
                reportStats();
              });
            break;
          default:
            break;
        }
        break;
      }
      case "heartbeat_now":
        triggerManualHeartbeatForSession(msg.sessionId);
        break;
      case "reload_config":
        invalidatePlushkinConfigCache();
        void getPlushkinConfig(true);
        break;
      case "drain":
        isDraining = true;
        reportStats();
        break;
      case "shutdown":
        process.exit(0);
        break;
    }
  } catch (err) {
    console.error(`[${WORKER_ID}] IPC message error:`, err);
    if (msg.type === "session_requested") {
      sendToSupervisor({
        type: "session_ack",
        reqId: msg.reqId,
        ok: false,
        error: err instanceof Error ? err.message : "Worker dispatch error",
      });
    }
  }
});

process.on("disconnect", () => {
  process.exit(0);
});
process.on("SIGTERM", () => {
  process.exit(0);
});
process.on("SIGINT", () => {
  process.exit(0);
});

sendToSupervisor({ type: "ready", workerId: WORKER_ID, pid: process.pid });
reportStats();
