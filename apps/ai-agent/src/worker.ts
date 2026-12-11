import { config } from "dotenv";
import path from "node:path";
import type {
  AgentFloorUpdateWebhook,
  AgentSessionRequestedWebhook,
  AgentWebhookPayload,
  AgentWorkerMeetingDTO,
  MeetingCatchUpResponseDTO,
} from "@lsm/shared";
import { getPlushkinConfig, invalidatePlushkinConfigCache } from "./config-client.js";
import { SessionPriorityQueue } from "./priority-queue.js";
import {
  generateSessionCatchUp,
  getActiveSessionsSnapshot,
  handleCallEnded,
  handleChatMention,
  handleFloorUpdated,
  handleModeChanged,
  handleSessionRequested,
  handleSessionTerminated,
  handleTranscriptBatch,
  handleTranscriptUtterance,
  shutdownAllSessions,
  triggerManualHeartbeatForSession,
} from "./session-manager.js";
import { processRecordingReadyWebhook } from "./stt/postprocess.js";

config({ path: path.resolve(import.meta.dirname, "../../../.env") });

const WORKER_ID = process.env.PLUSHKIN_WORKER_ID || `worker-${process.pid}`;
let totalHandledSessions = 0;
let startingSessions = 0;
let activePostProcessJobs = 0;
let isDraining = false;
let shuttingDown = false;

const sessionPriorityQueue = new SessionPriorityQueue();
const pendingCoalescedFloors = new Map<string, AgentFloorUpdateWebhook>();
const meetingToSession = new Map<string, string>();

function enqueueFloorUpdate(payload: AgentFloorUpdateWebhook): Promise<void> {
  const prev = pendingCoalescedFloors.get(payload.sessionId);
  const merged: AgentFloorUpdateWebhook = prev
    ? {
        ...payload,
        bargeIn: prev.bargeIn || payload.bargeIn,
        bargeInBy: payload.bargeIn ? payload.bargeInBy : prev.bargeInBy,
        force: Boolean(prev.force || payload.force),
      }
    : payload;
  pendingCoalescedFloors.set(payload.sessionId, merged);

  return sessionPriorityQueue.enqueue(
    payload.sessionId,
    0,
    async () => {
      const latest = pendingCoalescedFloors.get(payload.sessionId);
      pendingCoalescedFloors.delete(payload.sessionId);
      if (latest) {
        await handleFloorUpdated(latest);
      }
    },
    { coalesceKey: "floor" },
  );
}

export type SupervisorToWorkerMsg =
  | { type: "session_requested"; reqId: string; payload: AgentSessionRequestedWebhook }
  | { type: "webhook_event"; payload: AgentWebhookPayload; knownSessionId?: string | null }
  | { type: "heartbeat_now"; sessionId: string }
  | {
      type: "catch_up";
      reqId: string;
      sessionId: string;
      meetingId?: string;
      requesterName?: string;
      sinceMinutes?: number;
    }
  | { type: "reload_config" }
  | { type: "drain" }
  | { type: "shutdown" };

export type WorkerToSupervisorMsg =
  | { type: "ready"; workerId: string; pid: number }
  | { type: "session_ack"; reqId: string; ok: boolean; error?: string }
  | {
      type: "catch_up_res";
      reqId: string;
      ok: boolean;
      data?: MeetingCatchUpResponseDTO;
      error?: string;
    }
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

async function gracefulShutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(statsTimer);
  const forceTimer = setTimeout(() => {
    process.exit(0);
  }, 4_000);
  forceTimer.unref?.();
  await shutdownAllSessions().catch(() => {});
  process.exit(0);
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
    void gracefulShutdown();
  }
}

const statsTimer = setInterval(reportStats, 2_000);
statsTimer.unref?.();

process.on("message", (msg: SupervisorToWorkerMsg) => {
  if (!msg || typeof msg !== "object") return;

  const dispatch = async () => {
    switch (msg.type) {
      case "session_requested": {
        totalHandledSessions++;
        startingSessions++;
        meetingToSession.set(msg.payload.meetingId, msg.payload.sessionId);
        try {
          await sessionPriorityQueue.enqueue(msg.payload.sessionId, 0, async () => {
            await handleSessionRequested(msg.payload);
          });
          sendToSupervisor({ type: "session_ack", reqId: msg.reqId, ok: true });
          reportStats();
        } catch (err) {
          sendToSupervisor({
            type: "session_ack",
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : "Worker dispatch error",
          });
        } finally {
          startingSessions = Math.max(0, startingSessions - 1);
        }
        break;
      }
      case "webhook_event": {
        const payload = msg.payload;
        switch (payload.event) {
          case "transcript.utterance": {
            const isDirectPriority =
              payload.priority === "direct" || Boolean(payload.utterance?.wakeWordDetected);
            await sessionPriorityQueue.enqueue(
              payload.sessionId,
              isDirectPriority ? 1 : 2,
              () => handleTranscriptUtterance(payload),
              isDirectPriority ? undefined : { maxPendingForPriority: 30 },
            );
            break;
          }
          case "transcript.utterance_batch":
            await sessionPriorityQueue.enqueue(
              payload.sessionId,
              2,
              () => handleTranscriptBatch(payload),
              { maxPendingForPriority: 15 },
            );
            break;
          case "room.floor_updated":
            await enqueueFloorUpdate(payload);
            break;
          case "agent.mode.changed":
            await sessionPriorityQueue.enqueue(payload.sessionId, 0, () =>
              handleModeChanged(payload),
            );
            break;
          case "agent.session.terminated":
            pendingCoalescedFloors.delete(payload.sessionId);
            await sessionPriorityQueue.enqueue(payload.sessionId, 0, () =>
              handleSessionTerminated(payload),
            );
            reportStats();
            break;
          case "call.ended": {
            const targetSessionId = meetingToSession.get(payload.meetingId);
            meetingToSession.delete(payload.meetingId);
            if (targetSessionId) {
              pendingCoalescedFloors.delete(targetSessionId);
              await sessionPriorityQueue.enqueue(targetSessionId, 0, () =>
                handleCallEnded(payload),
              );
            } else {
              await sessionPriorityQueue.waitIdleAll();
              await handleCallEnded(payload);
            }
            reportStats();
            break;
          }
          case "recording.ready":
            activePostProcessJobs++;
            reportStats();
            void processRecordingReadyWebhook(payload, msg.knownSessionId)
              .catch((err) => console.error(`[${WORKER_ID}] recording.ready failed:`, err))
              .finally(() => {
                activePostProcessJobs = Math.max(0, activePostProcessJobs - 1);
                reportStats();
              });
            break;
          case "chat.mention":
            void handleChatMention(payload).catch((err) =>
              console.error(`[${WORKER_ID}] chat.mention failed:`, err),
            );
            break;
          default:
            break;
        }
        break;
      }
      case "heartbeat_now":
        await sessionPriorityQueue.enqueue(msg.sessionId, 2, async () => {
          triggerManualHeartbeatForSession(msg.sessionId);
        });
        break;
      case "catch_up": {
        // Out-of-band: catch-up LLM call (up to 14s) must NEVER block live utterances or floor updates!
        void (async () => {
          try {
            const data = await generateSessionCatchUp(msg.sessionId, {
              requesterName: msg.requesterName,
              sinceMinutes: msg.sinceMinutes,
            });
            if (!data) {
              sendToSupervisor({
                type: "catch_up_res",
                reqId: msg.reqId,
                ok: false,
                error: "Session not found",
              });
              return;
            }
            sendToSupervisor({
              type: "catch_up_res",
              reqId: msg.reqId,
              ok: true,
              data,
            });
          } catch (err) {
            sendToSupervisor({
              type: "catch_up_res",
              reqId: msg.reqId,
              ok: false,
              error: err instanceof Error ? err.message : "Catch-up generation failed",
            });
          }
        })();
        break;
      }
      case "reload_config":
        invalidatePlushkinConfigCache();
        void getPlushkinConfig(true);
        break;
      case "drain":
        isDraining = true;
        reportStats();
        break;
      case "shutdown":
        await gracefulShutdown();
        break;
    }
  };

  void dispatch().catch((err) => {
    console.error(`[${WORKER_ID}] IPC message error:`, err);
  });
});

process.on("disconnect", () => {
  void gracefulShutdown();
});
process.on("SIGTERM", () => {
  void gracefulShutdown();
});
process.on("SIGINT", () => {
  void gracefulShutdown();
});

sendToSupervisor({ type: "ready", workerId: WORKER_ID, pid: process.pid });
reportStats();
