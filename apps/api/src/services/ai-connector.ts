import { and, asc, count, eq, inArray, lte } from "drizzle-orm";
import type { AgentWebhookPayload, RecordingMode } from "@lsm/shared";
import { LSM_SIGNATURE_HEADER, signWebhookPayload } from "@lsm/shared/crypto";
import { db } from "../db/index.js";
import {
  aiAgents,
  aiAgentSessions,
  callSessions,
  recordings,
  webhookDeliveries,
} from "../db/schema.js";
import { env } from "../env.js";
import { signRecordingDownloadToken } from "./auth.js";
import { headObjectSizeFromS3 } from "./s3.js";
import { validateOutboundUrl } from "./url-guard.js";

export async function sendAgentWebhook(input: {
  webhookUrl: string;
  webhookSecret: string;
  pathSuffix: string;
  payload: AgentWebhookPayload;
}): Promise<{ ok: boolean; status: number; error?: string }> {
  const baseUrl = input.webhookUrl.replace(/\/+$/, "");
  const url = `${baseUrl}${input.pathSuffix}`;
  const urlCheck = await validateOutboundUrl(url, {
    requireHttps: false,
    allowPrivateNetwork: true,
  });
  if (!urlCheck.ok) {
    return { ok: false, status: 0, error: `Blocked webhook URL: ${urlCheck.error}` };
  }

  const rawBody = JSON.stringify(input.payload);
  const signature = signWebhookPayload(rawBody, input.webhookSecret);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LSM_SIGNATURE_HEADER]: signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return { ok: false, status: response.status, error: text || response.statusText };
    }

    return { ok: true, status: response.status };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : "Unknown webhook error",
    };
  }
}

function computeNextRetryAt(attempts: number): Date {
  // Exponential backoff: 2s, 6s, 18s, 54s, 162s (capped at 5 min)
  const delayMs = Math.min(300_000, 2_000 * Math.pow(3, Math.max(0, attempts - 1)));
  return new Date(Date.now() + delayMs);
}

export async function attemptWebhookDelivery(deliveryId: string): Promise<{
  ok: boolean;
  status: number;
  error?: string;
}> {
  const [row] = await db
    .select({
      delivery: webhookDeliveries,
      agent: aiAgents,
    })
    .from(webhookDeliveries)
    .innerJoin(aiAgents, eq(webhookDeliveries.agentId, aiAgents.id))
    .where(eq(webhookDeliveries.id, deliveryId))
    .limit(1);

  if (!row) {
    return { ok: false, status: 404, error: "Delivery not found" };
  }

  const { delivery, agent } = row;
  const nextAttempts = delivery.attempts + 1;

  const result = await sendAgentWebhook({
    webhookUrl: agent.webhookUrl,
    webhookSecret: agent.webhookSecret,
    pathSuffix: delivery.pathSuffix,
    payload: delivery.payload,
  });

  const now = new Date();
  if (result.ok) {
    await db
      .update(webhookDeliveries)
      .set({
        status: "delivered",
        attempts: nextAttempts,
        lastStatusCode: result.status,
        lastError: null,
        nextRetryAt: null,
        deliveredAt: now,
        updatedAt: now,
      })
      .where(eq(webhookDeliveries.id, delivery.id));
    return result;
  }

  const exhausted = nextAttempts >= delivery.maxAttempts;
  await db
    .update(webhookDeliveries)
    .set({
      status: exhausted ? "failed" : "pending",
      attempts: nextAttempts,
      lastStatusCode: result.status || null,
      lastError: (result.error ?? `HTTP ${result.status}`).slice(0, 1000),
      nextRetryAt: exhausted ? null : computeNextRetryAt(nextAttempts),
      updatedAt: now,
    })
    .where(eq(webhookDeliveries.id, delivery.id));

  return result;
}

export async function enqueueAndDispatchAgentWebhook(input: {
  agentId: string;
  callSessionId?: string | null;
  pathSuffix: string;
  payload: AgentWebhookPayload;
  dedupeKey?: string | null;
  maxAttempts?: number;
}): Promise<{ deliveryId: string | null; ok: boolean; status: number; error?: string }> {
  const [inserted] = await db
    .insert(webhookDeliveries)
    .values({
      dedupeKey: input.dedupeKey ?? null,
      agentId: input.agentId,
      callSessionId: input.callSessionId ?? null,
      event: input.payload.event,
      pathSuffix: input.pathSuffix,
      payload: input.payload,
      status: "pending",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 5,
      nextRetryAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: webhookDeliveries.id });

  if (!inserted) {
    // Already enqueued for this dedupeKey
    return { deliveryId: null, ok: true, status: 200 };
  }

  const res = await attemptWebhookDelivery(inserted.id);
  return { deliveryId: inserted.id, ...res };
}

export async function retryWebhookDeliveryById(deliveryId: string): Promise<{
  ok: boolean;
  status: number;
  error?: string;
}> {
  const [existing] = await db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, deliveryId))
    .limit(1);

  if (!existing) {
    return { ok: false, status: 404, error: "Доставка вебхука не найдена" };
  }

  const nextMaxAttempts =
    existing.attempts >= existing.maxAttempts ? existing.attempts + 1 : existing.maxAttempts;

  await db
    .update(webhookDeliveries)
    .set({
      status: "pending",
      maxAttempts: nextMaxAttempts,
      nextRetryAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(webhookDeliveries.id, existing.id));

  return attemptWebhookDelivery(existing.id);
}

async function getMeetingAgents(callSessionId: string) {
  const sessionRows = await db
    .select({ agentId: aiAgentSessions.agentId })
    .from(aiAgentSessions)
    .where(eq(aiAgentSessions.callSessionId, callSessionId));

  const agentIds = Array.from(new Set(sessionRows.map((r) => r.agentId)));
  if (agentIds.length === 0) return [];

  return db
    .select()
    .from(aiAgents)
    .where(and(inArray(aiAgents.id, agentIds), eq(aiAgents.enabled, true)));
}

export async function dispatchCallEndedWebhooks(
  meeting: typeof callSessions.$inferSelect,
  reason: "host_ended" | "room_finished" | "call_ended",
): Promise<number> {
  const endedAt = meeting.endedAt ?? new Date();
  const startedAt = meeting.createdAt;
  const durationSec = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000));

  const [recCountRow] = await db
    .select({ total: count() })
    .from(recordings)
    .where(eq(recordings.callSessionId, meeting.id));
  const recordingCount = Number(recCountRow?.total ?? 0);

  const agents = await getMeetingAgents(meeting.id);
  let dispatched = 0;

  for (const agent of agents) {
    await enqueueAndDispatchAgentWebhook({
      agentId: agent.id,
      callSessionId: meeting.id,
      pathSuffix: "/events",
      dedupeKey: `call.ended:${meeting.id}:${agent.id}`,
      payload: {
        event: "call.ended",
        timestamp: new Date().toISOString(),
        meetingId: meeting.id,
        conversationId: meeting.conversationId,
        title: meeting.title,
        reason,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        durationSec,
        recordingCount,
      },
    });
    dispatched++;
  }

  return dispatched;
}

export async function dispatchRecordingReadyWebhooks(
  meeting: typeof callSessions.$inferSelect,
  rec: typeof recordings.$inferSelect,
): Promise<number> {
  let sizeBytes = rec.sizeBytes ?? null;
  if (sizeBytes === null) {
    sizeBytes = await headObjectSizeFromS3(rec.s3Key);
    if (sizeBytes !== null) {
      await db
        .update(recordings)
        .set({ sizeBytes })
        .where(eq(recordings.id, rec.id));
    }
  }

  const agents = (await getMeetingAgents(meeting.id)).filter((a) =>
    a.capabilities.includes("recording_read"),
  );

  let dispatched = 0;
  for (const agent of agents) {
    const { token, expiresAt } = await signRecordingDownloadToken({
      recordingId: rec.id,
      agentId: agent.id,
    });
    const downloadUrl = `${env.API_PUBLIC_URL.replace(/\/+$/, "")}/api/v1/connector/recordings/${rec.id}/download?token=${encodeURIComponent(token)}`;

    await enqueueAndDispatchAgentWebhook({
      agentId: agent.id,
      callSessionId: meeting.id,
      pathSuffix: "/events",
      dedupeKey: `recording.ready:${rec.id}:${agent.id}`,
      payload: {
        event: "recording.ready",
        timestamp: new Date().toISOString(),
        meetingId: meeting.id,
        conversationId: meeting.conversationId,
        recordingId: rec.id,
        mode: rec.mode as RecordingMode,
        s3Key: rec.s3Key,
        sizeBytes,
        durationSec: rec.durationSec,
        downloadUrl,
        expiresAt,
      },
    });
    dispatched++;
  }

  return dispatched;
}

let webhookRetryTimer: ReturnType<typeof setInterval> | null = null;
let isPollingWebhooks = false;

async function pollDueWebhookRetries(): Promise<void> {
  if (isPollingWebhooks) return;
  isPollingWebhooks = true;
  try {
    const due = await db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.status, "pending"),
          lte(webhookDeliveries.nextRetryAt, new Date()),
        ),
      )
      .orderBy(asc(webhookDeliveries.nextRetryAt))
      .limit(20);

    for (const row of due) {
      try {
        await attemptWebhookDelivery(row.id);
      } catch (err) {
        console.error("[webhooks] Retry attempt failed for", row.id, err);
      }
    }
  } catch {
    // Ignore transient startup errors
  } finally {
    isPollingWebhooks = false;
  }
}

export function startWebhookRetryDispatcher(intervalMs = 2500): void {
  if (webhookRetryTimer) return;
  webhookRetryTimer = setInterval(() => {
    void pollDueWebhookRetries();
  }, intervalMs);
  webhookRetryTimer.unref?.();
}
