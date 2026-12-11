import { desc, eq, gte, inArray, sql } from "drizzle-orm";
import {
  microUsdToUsd,
  type AiAgentUsageByDayDTO,
  type AiAgentUsageByMeetingDTO,
  type AiAgentUsageByModelDTO,
  type AiAgentUsageByOperationDTO,
  type AiAgentUsageRecentItemDTO,
  type AiAgentUsageStatsDTO,
  type AiUsageCostSource,
  type AiUsageOperation,
  type AiUsageRange,
  type AiUsageServiceType,
  type ConnectorReportAiUsageInput,
} from "@lsm/shared";
import { db } from "../db/index.js";
import { aiAgentUsageLogs, callSessions } from "../db/schema.js";

function resolveRangeStart(range: AiUsageRange): Date | null {
  const now = Date.now();
  if (range === "24h") return new Date(now - 24 * 60 * 60 * 1000);
  if (range === "7d") return new Date(now - 7 * 24 * 60 * 60 * 1000);
  if (range === "30d") return new Date(now - 30 * 24 * 60 * 60 * 1000);
  return null;
}

export async function recordAiUsage(
  input: ConnectorReportAiUsageInput & { agentId?: string | null },
): Promise<string> {
  const inputTokens = Math.max(0, Math.round(input.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(input.outputTokens ?? 0));
  const cachedTokens = Math.max(0, Math.round(input.cachedTokens ?? 0));
  const totalTokens = Math.max(
    inputTokens + outputTokens,
    Math.round(input.totalTokens ?? 0),
  );

  const baseValues = {
    agentId: input.agentId ?? null,
    callSessionId: input.callSessionId ?? null,
    conversationId: input.conversationId ?? null,
    serviceType: input.serviceType,
    operation: input.operation ?? "other",
    provider: input.provider,
    model: input.model ?? "",
    status: input.status ?? "ok",
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens,
    audioDurationMs: Math.max(0, Math.round(input.audioDurationMs ?? 0)),
    charactersCount: Math.max(0, Math.round(input.charactersCount ?? 0)),
    latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
    costMicroUsd: Math.max(0, Math.round(input.costMicroUsd ?? 0)),
    costSource: input.costSource ?? "estimated",
    errorMessage: input.errorMessage ? input.errorMessage.slice(0, 400) : null,
  };

  try {
    const [inserted] = await db
      .insert(aiAgentUsageLogs)
      .values(baseValues)
      .returning({ id: aiAgentUsageLogs.id });
    return inserted!.id;
  } catch (err) {
    // Retry without foreign-key references if callSession/conversation was deleted concurrently
    const pgCode = (err as { code?: string; cause?: { code?: string } })?.code ??
      (err as { cause?: { code?: string } })?.cause?.code;
    if (pgCode === "23503" && (baseValues.callSessionId || baseValues.conversationId)) {
      const [inserted] = await db
        .insert(aiAgentUsageLogs)
        .values({
          ...baseValues,
          callSessionId: null,
          conversationId: null,
        })
        .returning({ id: aiAgentUsageLogs.id });
      return inserted!.id;
    }
    throw err;
  }
}

export async function clearAiUsageStats(): Promise<number> {
  const deleted = await db
    .delete(aiAgentUsageLogs)
    .returning({ id: aiAgentUsageLogs.id });
  return deleted.length;
}

export async function getAiUsageStats(range: AiUsageRange = "7d"): Promise<AiAgentUsageStatsDTO> {
  const now = new Date();
  const fromDate = resolveRangeStart(range);
  const whereClause = fromDate ? gte(aiAgentUsageLogs.createdAt, fromDate) : undefined;

  const [totalsRows, byDayRows, byModelRows, byOpRows, topMeetingRows, recentRows] =
    await Promise.all([
      db
        .select({
          totalCostMicro: sql<number>`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)::double precision`,
          llmCostMicro: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.serviceType} = 'llm' then ${aiAgentUsageLogs.costMicroUsd} else 0 end), 0)::double precision`,
          sttCostMicro: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.serviceType} = 'stt' then ${aiAgentUsageLogs.costMicroUsd} else 0 end), 0)::double precision`,
          ttsCostMicro: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.serviceType} = 'tts' then ${aiAgentUsageLogs.costMicroUsd} else 0 end), 0)::double precision`,
          totalRequests: sql<number>`count(*)::int`,
          errorRequests: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.status} = 'error' then 1 else 0 end), 0)::int`,
          freeRequests: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.costSource} = 'free' then 1 else 0 end), 0)::int`,
          paidRequests: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.costSource} <> 'free' then 1 else 0 end), 0)::int`,
          totalTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.totalTokens}), 0)::double precision`,
          inputTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.inputTokens}), 0)::double precision`,
          outputTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.outputTokens}), 0)::double precision`,
          cachedTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.cachedTokens}), 0)::double precision`,
          totalAudioMs: sql<number>`coalesce(sum(${aiAgentUsageLogs.audioDurationMs}), 0)::double precision`,
          totalTtsChars: sql<number>`coalesce(sum(${aiAgentUsageLogs.charactersCount}), 0)::double precision`,
          avgLatencyMs: sql<number>`coalesce(avg(${aiAgentUsageLogs.latencyMs}), 0)::double precision`,
        })
        .from(aiAgentUsageLogs)
        .where(whereClause),

      db
        .select({
          bucket:
            range === "24h"
              ? sql<string>`to_char(date_trunc('hour', ${aiAgentUsageLogs.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"')`
              : sql<string>`to_char(date_trunc('day', ${aiAgentUsageLogs.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
          costMicro: sql<number>`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)::double precision`,
          requests: sql<number>`count(*)::int`,
          totalTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.totalTokens}), 0)::double precision`,
        })
        .from(aiAgentUsageLogs)
        .where(whereClause)
        .groupBy(sql`1`)
        .orderBy(sql`1 asc`),

      db
        .select({
          serviceType: aiAgentUsageLogs.serviceType,
          provider: aiAgentUsageLogs.provider,
          model: aiAgentUsageLogs.model,
          requests: sql<number>`count(*)::int`,
          errorRequests: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.status} = 'error' then 1 else 0 end), 0)::int`,
          inputTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.inputTokens}), 0)::double precision`,
          outputTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.outputTokens}), 0)::double precision`,
          cachedTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.cachedTokens}), 0)::double precision`,
          totalTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.totalTokens}), 0)::double precision`,
          audioMs: sql<number>`coalesce(sum(${aiAgentUsageLogs.audioDurationMs}), 0)::double precision`,
          ttsChars: sql<number>`coalesce(sum(${aiAgentUsageLogs.charactersCount}), 0)::double precision`,
          costMicro: sql<number>`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)::double precision`,
          avgLatencyMs: sql<number>`coalesce(avg(${aiAgentUsageLogs.latencyMs}), 0)::double precision`,
          providerCostHits: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.costSource} = 'provider' then 1 else 0 end), 0)::int`,
          freeHits: sql<number>`coalesce(sum(case when ${aiAgentUsageLogs.costSource} = 'free' then 1 else 0 end), 0)::int`,
        })
        .from(aiAgentUsageLogs)
        .where(whereClause)
        .groupBy(
          aiAgentUsageLogs.serviceType,
          aiAgentUsageLogs.provider,
          aiAgentUsageLogs.model,
        )
        .orderBy(
          desc(sql`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)`),
          desc(sql`count(*)`),
        )
        .limit(40),

      db
        .select({
          operation: aiAgentUsageLogs.operation,
          requests: sql<number>`count(*)::int`,
          totalTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.totalTokens}), 0)::double precision`,
          costMicro: sql<number>`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)::double precision`,
        })
        .from(aiAgentUsageLogs)
        .where(whereClause)
        .groupBy(aiAgentUsageLogs.operation)
        .orderBy(
          desc(sql`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)`),
          desc(sql`count(*)`),
        ),

      db
        .select({
          callSessionId: aiAgentUsageLogs.callSessionId,
          requests: sql<number>`count(*)::int`,
          totalTokens: sql<number>`coalesce(sum(${aiAgentUsageLogs.totalTokens}), 0)::double precision`,
          costMicro: sql<number>`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)::double precision`,
          lastAt: sql<string>`max(${aiAgentUsageLogs.createdAt})::text`,
        })
        .from(aiAgentUsageLogs)
        .where(
          whereClause
            ? sql`${whereClause} AND ${aiAgentUsageLogs.callSessionId} IS NOT NULL`
            : sql`${aiAgentUsageLogs.callSessionId} IS NOT NULL`,
        )
        .groupBy(aiAgentUsageLogs.callSessionId)
        .orderBy(
          desc(sql`coalesce(sum(${aiAgentUsageLogs.costMicroUsd}), 0)`),
          desc(sql`count(*)`),
        )
        .limit(10),

      db
        .select()
        .from(aiAgentUsageLogs)
        .where(whereClause)
        .orderBy(desc(aiAgentUsageLogs.createdAt))
        .limit(25),
    ]);

  const meetingIds = Array.from(
    new Set(
      [
        ...topMeetingRows.map((r) => r.callSessionId),
        ...recentRows.map((r) => r.callSessionId),
      ].filter((id): id is string => Boolean(id)),
    ),
  );

  const meetingTitleMap = new Map<string, string>();
  if (meetingIds.length > 0) {
    const meetingRows = await db
      .select({ id: callSessions.id, title: callSessions.title })
      .from(callSessions)
      .where(inArray(callSessions.id, meetingIds));
    for (const m of meetingRows) {
      meetingTitleMap.set(m.id, m.title);
    }
  }

  const t = totalsRows[0];
  const totals = {
    totalCostUsd: microUsdToUsd(Number(t?.totalCostMicro ?? 0)),
    llmCostUsd: microUsdToUsd(Number(t?.llmCostMicro ?? 0)),
    sttCostUsd: microUsdToUsd(Number(t?.sttCostMicro ?? 0)),
    ttsCostUsd: microUsdToUsd(Number(t?.ttsCostMicro ?? 0)),
    totalRequests: Number(t?.totalRequests ?? 0),
    errorRequests: Number(t?.errorRequests ?? 0),
    freeRequests: Number(t?.freeRequests ?? 0),
    paidRequests: Number(t?.paidRequests ?? 0),
    totalTokens: Math.round(Number(t?.totalTokens ?? 0)),
    inputTokens: Math.round(Number(t?.inputTokens ?? 0)),
    outputTokens: Math.round(Number(t?.outputTokens ?? 0)),
    cachedTokens: Math.round(Number(t?.cachedTokens ?? 0)),
    totalAudioSec: Math.round(Number(t?.totalAudioMs ?? 0) / 1000),
    totalTtsChars: Math.round(Number(t?.totalTtsChars ?? 0)),
    avgLatencyMs: Math.round(Number(t?.avgLatencyMs ?? 0)),
  };

  const byDay: AiAgentUsageByDayDTO[] = byDayRows.map((r) => ({
    date: r.bucket,
    costUsd: microUsdToUsd(Number(r.costMicro ?? 0)),
    requests: Number(r.requests ?? 0),
    totalTokens: Math.round(Number(r.totalTokens ?? 0)),
  }));

  const byModel: AiAgentUsageByModelDTO[] = byModelRows.map((r) => {
    const reqs = Number(r.requests ?? 0);
    let costSource: AiUsageCostSource = "estimated";
    if (reqs > 0 && Number(r.freeHits ?? 0) === reqs) {
      costSource = "free";
    } else if (Number(r.providerCostHits ?? 0) > 0) {
      costSource = "provider";
    }
    return {
      serviceType: r.serviceType as AiUsageServiceType,
      provider: r.provider,
      model: r.model || "(default)",
      requests: reqs,
      errorRequests: Number(r.errorRequests ?? 0),
      inputTokens: Math.round(Number(r.inputTokens ?? 0)),
      outputTokens: Math.round(Number(r.outputTokens ?? 0)),
      cachedTokens: Math.round(Number(r.cachedTokens ?? 0)),
      totalTokens: Math.round(Number(r.totalTokens ?? 0)),
      audioSec: Math.round(Number(r.audioMs ?? 0) / 1000),
      ttsChars: Math.round(Number(r.ttsChars ?? 0)),
      costUsd: microUsdToUsd(Number(r.costMicro ?? 0)),
      avgLatencyMs: Math.round(Number(r.avgLatencyMs ?? 0)),
      costSource,
    };
  });

  const byOperation: AiAgentUsageByOperationDTO[] = byOpRows.map((r) => ({
    operation: r.operation as AiUsageOperation,
    requests: Number(r.requests ?? 0),
    totalTokens: Math.round(Number(r.totalTokens ?? 0)),
    costUsd: microUsdToUsd(Number(r.costMicro ?? 0)),
  }));

  const topMeetings: AiAgentUsageByMeetingDTO[] = topMeetingRows
    .filter((r): r is typeof r & { callSessionId: string } => Boolean(r.callSessionId))
    .map((r) => ({
      callSessionId: r.callSessionId,
      title: meetingTitleMap.get(r.callSessionId) || "Встреча",
      requests: Number(r.requests ?? 0),
      totalTokens: Math.round(Number(r.totalTokens ?? 0)),
      costUsd: microUsdToUsd(Number(r.costMicro ?? 0)),
      lastAt: r.lastAt ? new Date(r.lastAt).toISOString() : now.toISOString(),
    }));

  const recent: AiAgentUsageRecentItemDTO[] = recentRows.map((r) => ({
    id: r.id,
    serviceType: r.serviceType as AiUsageServiceType,
    operation: r.operation as AiUsageOperation,
    provider: r.provider,
    model: r.model || "(default)",
    status: r.status as "ok" | "error",
    callSessionId: r.callSessionId,
    meetingTitle: r.callSessionId ? (meetingTitleMap.get(r.callSessionId) ?? null) : null,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    totalTokens: r.totalTokens,
    audioDurationMs: r.audioDurationMs,
    charactersCount: r.charactersCount,
    latencyMs: r.latencyMs,
    costUsd: microUsdToUsd(r.costMicroUsd),
    costSource: r.costSource as AiUsageCostSource,
    createdAt: r.createdAt.toISOString(),
  }));

  return {
    range,
    from: fromDate ? fromDate.toISOString() : null,
    to: now.toISOString(),
    totals,
    byDay,
    byModel,
    byOperation,
    topMeetings,
    recent,
  };
}
