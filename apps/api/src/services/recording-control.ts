import { and, eq, ne } from "drizzle-orm";
import type { ChatMessageDTO } from "@lsm/shared";
import { db } from "../db/index.js";
import { callSessions, messages, recordings } from "../db/schema.js";
import { getSocketServer } from "../realtime/socket.js";
import { dispatchRecordingReadyWebhooks } from "./ai-connector.js";
import { stopMeetingRecording } from "./livekit.js";
import { headObjectSizeFromS3 } from "./s3.js";

const pendingFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function cancelRecordingCompletionFallback(recordingId: string): void {
  const timer = pendingFallbackTimers.get(recordingId);
  if (timer) {
    clearTimeout(timer);
    pendingFallbackTimers.delete(recordingId);
  }
}

function hasRealLivekitEgress(egressId: string | null | undefined): boolean {
  if (!egressId) return false;
  const trimmed = egressId.trim();
  if (!trimmed) return false;
  return !trimmed.startsWith("mock") && !trimmed.startsWith("local");
}

async function emitSystemMessage(conversationId: string, content: string): Promise<void> {
  const [inserted] = await db
    .insert(messages)
    .values({
      conversationId,
      senderId: null,
      senderName: "LSM.Comms",
      senderRole: "admin",
      type: "system",
      content,
    })
    .returning();

  if (!inserted) return;
  const dto: ChatMessageDTO = {
    id: inserted.id,
    conversationId: inserted.conversationId,
    senderId: inserted.senderId,
    senderName: inserted.senderName,
    senderRole: inserted.senderRole,
    type: inserted.type,
    content: inserted.content,
    replyToId: inserted.replyToId,
    pinnedAt: inserted.pinnedAt?.toISOString() ?? null,
    createdAt: inserted.createdAt.toISOString(),
  };

  getSocketServer()?.to(`conversation:${conversationId}`).emit("message:new", dto);
}

function scheduleRecordingCompletionFallback(
  meetingId: string,
  recordingId: string,
  delayMs = 12_000,
  attempt = 1,
): void {
  cancelRecordingCompletionFallback(recordingId);

  const timer = setTimeout(() => {
    pendingFallbackTimers.delete(recordingId);
    void (async () => {
      try {
        const [rec] = await db
          .select()
          .from(recordings)
          .where(eq(recordings.id, recordingId))
          .limit(1);

        if (!rec || rec.status === "completed" || rec.status === "failed") {
          return;
        }

        const sizeBytes = await headObjectSizeFromS3(rec.s3Key);
        if (sizeBytes === null || sizeBytes <= 0) {
          if (attempt < 2) {
            scheduleRecordingCompletionFallback(meetingId, recordingId, 20_000, attempt + 1);
          }
          return;
        }

        const completedAt = new Date();
        const durationSec = Math.max(
          0,
          Math.round((completedAt.getTime() - rec.createdAt.getTime()) / 1000),
        );

        const [updatedRec] = await db
          .update(recordings)
          .set({
            status: "completed",
            completedAt,
            durationSec,
            sizeBytes,
          })
          .where(
            and(
              eq(recordings.id, rec.id),
              ne(recordings.status, "completed"),
              ne(recordings.status, "failed"),
            ),
          )
          .returning();

        if (!updatedRec) return;

        const [meeting] = await db
          .select()
          .from(callSessions)
          .where(eq(callSessions.id, meetingId))
          .limit(1);

        if (!meeting) return;

        getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:recording", {
          meetingId: meeting.id,
          recordingId: null,
          mode: null,
          status: "completed",
        });

        await emitSystemMessage(
          meeting.conversationId,
          `Запись встречи готова и сохранена в S3: ${updatedRec.s3Key}`,
        );

        await dispatchRecordingReadyWebhooks(meeting, updatedRec);
      } catch (err) {
        console.error("[recording-control] Fallback completion check failed:", err);
      }
    })();
  }, delayMs);

  timer.unref?.();
  pendingFallbackTimers.set(recordingId, timer);
}

/**
 * Stops an active recording cleanly:
 * - For real LiveKit Egress (`egressId` non-mock), lets `egress_ended` webhook finalize & dispatch
 *   `recording.ready` once S3 upload finishes (with a delayed S3-verified fallback check).
 * - For local/mock recordings without real Egress, finalizes & dispatches immediately.
 */
export async function stopAndFinalizeRecording(input: {
  meeting: typeof callSessions.$inferSelect;
  recording: typeof recordings.$inferSelect;
  stoppedAt?: Date;
  immediateSystemMessage?: string;
  stoppingSystemMessage?: string;
}): Promise<{
  status: "completed" | "stopping";
  durationSec: number;
  sizeBytes: number | null;
  recording: typeof recordings.$inferSelect | null;
}> {
  const { meeting, recording } = input;
  const stoppedAt = input.stoppedAt ?? new Date();
  const durationSec = Math.max(
    0,
    Math.round((stoppedAt.getTime() - recording.createdAt.getTime()) / 1000),
  );

  if (recording.egressId) {
    try {
      await stopMeetingRecording(recording.egressId);
    } catch {
      // Egress could already be stopped/finishing
    }
  }

  if (hasRealLivekitEgress(recording.egressId)) {
    getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:recording", {
      meetingId: meeting.id,
      recordingId: null,
      mode: null,
      status: "stopping",
    });

    if (input.stoppingSystemMessage) {
      await emitSystemMessage(meeting.conversationId, input.stoppingSystemMessage);
    }

    scheduleRecordingCompletionFallback(meeting.id, recording.id, 12_000, 1);

    return {
      status: "stopping",
      durationSec,
      sizeBytes: null,
      recording: null,
    };
  }

  const sizeBytes = await headObjectSizeFromS3(recording.s3Key);
  const [updatedRec] = await db
    .update(recordings)
    .set({
      status: "completed",
      completedAt: stoppedAt,
      durationSec,
      ...(sizeBytes !== null ? { sizeBytes } : {}),
    })
    .where(eq(recordings.id, recording.id))
    .returning();

  getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:recording", {
    meetingId: meeting.id,
    recordingId: null,
    mode: null,
    status: "completed",
  });

  if (input.immediateSystemMessage) {
    await emitSystemMessage(meeting.conversationId, input.immediateSystemMessage);
  }

  if (updatedRec) {
    void dispatchRecordingReadyWebhooks(meeting, updatedRec).catch(() => {});
  }

  return {
    status: "completed",
    durationSec,
    sizeBytes,
    recording: updatedRec ?? null,
  };
}
