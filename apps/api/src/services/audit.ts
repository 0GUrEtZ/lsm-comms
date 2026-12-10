import { db } from "../db/index.js";
import { auditLogs } from "../db/schema.js";

export interface RecordAuditLogInput {
  actorId?: string | null;
  actorName: string;
  actorRole?: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  summary: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}

export async function recordAuditLog(input: RecordAuditLogInput): Promise<void> {
  try {
    await db.insert(auditLogs).values({
      actorId: input.actorId ?? null,
      actorName: input.actorName,
      actorRole: input.actorRole ?? "system",
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      summary: input.summary,
      metadata: input.metadata ?? {},
      ipAddress: input.ipAddress ?? null,
    });
  } catch (err) {
    console.error("[audit] Failed to record audit log:", input.action, err);
  }
}
