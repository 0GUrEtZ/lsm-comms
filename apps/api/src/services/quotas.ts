import { eq, sql } from "drizzle-orm";
import type { SystemSettingsDTO, UpdateSystemSettingsInput } from "@lsm/shared";
import { db } from "../db/index.js";
import { attachments, messages, recordings, systemSettings, users } from "../db/schema.js";

const SETTINGS_ID = "default";
const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

let cachedSettings: { value: SystemSettingsDTO; expiresAt: number } | null = null;

export function invalidateSystemSettingsCache(): void {
  cachedSettings = null;
}

function toSettingsDto(row: typeof systemSettings.$inferSelect): SystemSettingsDTO {
  return {
    maxAttachmentMb: row.maxAttachmentMb,
    defaultUserStorageQuotaMb: row.defaultUserStorageQuotaMb,
    globalStorageQuotaGb: row.globalStorageQuotaGb,
    allowAudioVideoRecording: row.allowAudioVideoRecording,
    maxRecordingDurationMinutes: row.maxRecordingDurationMinutes,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getSystemSettings(bypassCache = false): Promise<SystemSettingsDTO> {
  const now = Date.now();
  if (!bypassCache && cachedSettings && cachedSettings.expiresAt > now) {
    return cachedSettings.value;
  }

  let [row] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.id, SETTINGS_ID))
    .limit(1);

  if (!row) {
    const [inserted] = await db
      .insert(systemSettings)
      .values({ id: SETTINGS_ID })
      .onConflictDoNothing()
      .returning();

    if (inserted) {
      row = inserted;
    } else {
      [row] = await db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.id, SETTINGS_ID))
        .limit(1);
    }
  }

  const dto: SystemSettingsDTO = row
    ? toSettingsDto(row)
    : {
        maxAttachmentMb: 50,
        defaultUserStorageQuotaMb: 2048,
        globalStorageQuotaGb: 25,
        allowAudioVideoRecording: true,
        maxRecordingDurationMinutes: 180,
        updatedAt: new Date().toISOString(),
      };

  cachedSettings = { value: dto, expiresAt: now + 5_000 };
  return dto;
}

export async function updateSystemSettings(
  input: UpdateSystemSettingsInput,
  updatedById: string,
): Promise<SystemSettingsDTO> {
  await getSystemSettings(true);

  const updates: Partial<typeof systemSettings.$inferInsert> = {
    updatedById,
    updatedAt: new Date(),
  };
  if (input.maxAttachmentMb !== undefined) updates.maxAttachmentMb = input.maxAttachmentMb;
  if (input.defaultUserStorageQuotaMb !== undefined) {
    updates.defaultUserStorageQuotaMb = input.defaultUserStorageQuotaMb;
  }
  if (input.globalStorageQuotaGb !== undefined) {
    updates.globalStorageQuotaGb = input.globalStorageQuotaGb;
  }
  if (input.allowAudioVideoRecording !== undefined) {
    updates.allowAudioVideoRecording = input.allowAudioVideoRecording;
  }
  if (input.maxRecordingDurationMinutes !== undefined) {
    updates.maxRecordingDurationMinutes = input.maxRecordingDurationMinutes;
  }

  const [updated] = await db
    .update(systemSettings)
    .set(updates)
    .where(eq(systemSettings.id, SETTINGS_ID))
    .returning();

  invalidateSystemSettingsCache();
  return updated ? toSettingsDto(updated) : getSystemSettings(true);
}

export async function getGlobalStorageUsage(): Promise<{
  attachmentsBytes: number;
  recordingsBytes: number;
  totalBytes: number;
}> {
  const [[attRow], [recRow]] = await Promise.all([
    db
      .select({
        total: sql<number>`coalesce(sum(${attachments.sizeBytes}), 0)::double precision`,
      })
      .from(attachments),
    db
      .select({
        total: sql<number>`coalesce(sum(${recordings.sizeBytes}), 0)::double precision`,
      })
      .from(recordings),
  ]);

  const attachmentsBytes = Math.max(0, Math.round(Number(attRow?.total ?? 0)));
  const recordingsBytes = Math.max(0, Math.round(Number(recRow?.total ?? 0)));
  return {
    attachmentsBytes,
    recordingsBytes,
    totalBytes: attachmentsBytes + recordingsBytes,
  };
}

export async function getUserStorageUsage(userId: string): Promise<{
  attachmentsBytes: number;
  recordingsBytes: number;
  totalBytes: number;
}> {
  const [[attRow], [recRow]] = await Promise.all([
    db
      .select({
        total: sql<number>`coalesce(sum(${attachments.sizeBytes}), 0)::double precision`,
      })
      .from(attachments)
      .innerJoin(messages, eq(attachments.messageId, messages.id))
      .where(eq(messages.senderId, userId)),
    db
      .select({
        total: sql<number>`coalesce(sum(${recordings.sizeBytes}), 0)::double precision`,
      })
      .from(recordings)
      .where(eq(recordings.startedById, userId)),
  ]);

  const attachmentsBytes = Math.max(0, Math.round(Number(attRow?.total ?? 0)));
  const recordingsBytes = Math.max(0, Math.round(Number(recRow?.total ?? 0)));
  return {
    attachmentsBytes,
    recordingsBytes,
    totalBytes: attachmentsBytes + recordingsBytes,
  };
}

export async function getAllUsersStorageUsage(): Promise<
  Map<string, { attachmentsBytes: number; recordingsBytes: number; totalBytes: number }>
> {
  const [attRows, recRows] = await Promise.all([
    db
      .select({
        userId: messages.senderId,
        total: sql<number>`coalesce(sum(${attachments.sizeBytes}), 0)::double precision`,
      })
      .from(attachments)
      .innerJoin(messages, eq(attachments.messageId, messages.id))
      .groupBy(messages.senderId),
    db
      .select({
        userId: recordings.startedById,
        total: sql<number>`coalesce(sum(${recordings.sizeBytes}), 0)::double precision`,
      })
      .from(recordings)
      .groupBy(recordings.startedById),
  ]);

  const map = new Map<
    string,
    { attachmentsBytes: number; recordingsBytes: number; totalBytes: number }
  >();

  for (const row of attRows) {
    if (!row.userId) continue;
    const bytes = Math.max(0, Math.round(Number(row.total ?? 0)));
    map.set(row.userId, { attachmentsBytes: bytes, recordingsBytes: 0, totalBytes: bytes });
  }

  for (const row of recRows) {
    if (!row.userId) continue;
    const bytes = Math.max(0, Math.round(Number(row.total ?? 0)));
    const prev = map.get(row.userId) ?? {
      attachmentsBytes: 0,
      recordingsBytes: 0,
      totalBytes: 0,
    };
    prev.recordingsBytes = bytes;
    prev.totalBytes = prev.attachmentsBytes + prev.recordingsBytes;
    map.set(row.userId, prev);
  }

  return map;
}

export async function checkAttachmentUploadQuota(input: {
  userId: string | null;
  fileSizes: number[];
}): Promise<{ ok: true; settings: SystemSettingsDTO } | { ok: false; status: number; error: string }> {
  const settings = await getSystemSettings();
  const maxFileBytes = settings.maxAttachmentMb * MB;
  let batchBytes = 0;

  for (const size of input.fileSizes) {
    if (size > maxFileBytes) {
      return {
        ok: false,
        status: 413,
        error: `Размер файла превышает установленный администратором лимит (${settings.maxAttachmentMb} МБ)`,
      };
    }
    batchBytes += size;
  }

  const globalUsage = await getGlobalStorageUsage();
  const globalLimitBytes = settings.globalStorageQuotaGb * GB;
  if (globalUsage.totalBytes + batchBytes > globalLimitBytes) {
    return {
      ok: false,
      status: 413,
      error: `Превышена общая квота хранилища платформы (${settings.globalStorageQuotaGb} ГБ). Обратитесь к администратору.`,
    };
  }

  if (input.userId) {
    const [userRow] = await db
      .select({ storageQuotaMb: users.storageQuotaMb })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1);

    const quotaMb = userRow?.storageQuotaMb ?? settings.defaultUserStorageQuotaMb;
    const quotaBytes = quotaMb * MB;
    const userUsage = await getUserStorageUsage(input.userId);
    if (userUsage.totalBytes + batchBytes > quotaBytes) {
      return {
        ok: false,
        status: 413,
        error: `Превышена ваша квота хранилища (${quotaMb} МБ). Удалите старые файлы или обратитесь к администратору.`,
      };
    }
  }

  return { ok: true, settings };
}

export async function checkRecordingQuota(input: {
  userId: string;
  mode: "audio_video" | "audio_only";
}): Promise<{ ok: true; settings: SystemSettingsDTO } | { ok: false; status: number; error: string }> {
  const settings = await getSystemSettings();
  if (input.mode === "audio_video" && !settings.allowAudioVideoRecording) {
    return {
      ok: false,
      status: 403,
      error:
        "Видеозапись встреч (audio_video) отключена политикой администратора. Используйте режим «Только звук».",
    };
  }

  const globalUsage = await getGlobalStorageUsage();
  const globalLimitBytes = settings.globalStorageQuotaGb * GB;
  if (globalUsage.totalBytes >= globalLimitBytes) {
    return {
      ok: false,
      status: 413,
      error: `Невозможно начать запись: достигнута общая квота хранилища (${settings.globalStorageQuotaGb} ГБ).`,
    };
  }

  const [userRow] = await db
    .select({ storageQuotaMb: users.storageQuotaMb })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  const quotaMb = userRow?.storageQuotaMb ?? settings.defaultUserStorageQuotaMb;
  const userUsage = await getUserStorageUsage(input.userId);
  if (userUsage.totalBytes >= quotaMb * MB) {
    return {
      ok: false,
      status: 413,
      error: `Невозможно начать запись: превышена ваша квота хранилища (${quotaMb} МБ).`,
    };
  }

  return { ok: true, settings };
}
