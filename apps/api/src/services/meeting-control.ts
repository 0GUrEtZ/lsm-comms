import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import type {
  ConnectorRoomEndInput,
  ConnectorRoomInviteInput,
  ConnectorRoomLobbyInput,
  ConnectorRoomModerateInput,
  ConnectorRoomRecordingInput,
  ConnectorRoomSettingsInput,
  RecordingMode,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  aiAgents,
  aiAgentSessions,
  callSessions,
  conversations,
  lobbyRequests,
  meetingParticipants,
  recordings,
  users,
} from "../db/schema.js";
import { getSocketServer } from "../realtime/socket.js";
import { cancelAllRingingInvitesForCall, dispatchMeetingCallInvites } from "../routes/calls.js";
import {
  emitMeetingEventToUsers,
  issueGuestJoinSession,
  postSystemMessage,
} from "../routes/meetings.js";
import {
  dispatchCallEndedWebhooks,
  dispatchRecordingReadyWebhooks,
} from "./ai-connector.js";
import { recordAuditLog } from "./audit.js";
import {
  deleteLivekitRoom,
  listLivekitParticipants,
  muteAllLivekitAudio,
  muteLivekitParticipantAudio,
  muteLivekitParticipantVideo,
  removeLivekitParticipant,
  startMeetingRecording,
  stopMeetingRecording,
  updateLivekitParticipantPermissions,
  type LivekitRoomParticipantDTO,
} from "./livekit.js";
import {
  getOrganizerIdentitiesForMeeting,
  isProtectedMeetingTarget,
  type VerifiedMeetingActor,
} from "./meeting-security.js";
import { checkRecordingQuota } from "./quotas.js";
import { headObjectSizeFromS3 } from "./s3.js";

export type MeetingRow = typeof callSessions.$inferSelect;

export interface RoomControlResult {
  ok: boolean;
  statusCode?: number;
  summary: string;
  error?: string;
  [k: string]: unknown;
}

function normalizeNameForSearch(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\s*\(гость\)\s*$/i, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveRoomParticipantTarget(
  participants: LivekitRoomParticipantDTO[],
  query: { targetIdentity?: string; targetName?: string },
):
  | { ok: true; participant: LivekitRoomParticipantDTO }
  | { ok: false; error: string } {
  const humanParticipants = participants.filter((p) => !p.isAiAgent);

  if (query.targetIdentity) {
    const exact = humanParticipants.find((p) => p.identity === query.targetIdentity);
    if (exact) return { ok: true, participant: exact };
    return {
      ok: false,
      error: `Участник (${query.targetIdentity}) сейчас не в комнате.`,
    };
  }

  const rawName = query.targetName?.trim();
  if (!rawName) {
    return { ok: false, error: "Не указано имя или идентификатор участника." };
  }

  const normQuery = normalizeNameForSearch(rawName);
  if (!normQuery) {
    return { ok: false, error: "Не указано имя участника." };
  }

  const exactMatches = humanParticipants.filter(
    (p) => normalizeNameForSearch(p.name) === normQuery,
  );
  if (exactMatches.length === 1) {
    return { ok: true, participant: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    return {
      ok: false,
      error: `Найдено несколько участников с именем ${rawName}: ${exactMatches.map((m) => m.name).join(", ")}.`,
    };
  }

  // Substring or Russian inflected stem match (e.g., "Ивана" -> "Иван")
  const stemQuery =
    normQuery.length >= 4 && /[аяуеюыи]$/.test(normQuery)
      ? normQuery.slice(0, -1)
      : normQuery;

  const partialMatches = humanParticipants.filter((p) => {
    const normName = normalizeNameForSearch(p.name);
    if (normName.includes(normQuery)) return true;
    if (stemQuery.length >= 3) {
      const words = normName.split(" ");
      return words.some((w) => w.startsWith(stemQuery));
    }
    return false;
  });

  if (partialMatches.length === 1) {
    return { ok: true, participant: partialMatches[0]! };
  }
  if (partialMatches.length > 1) {
    return {
      ok: false,
      error: `Уточните имя участника — подходят: ${partialMatches.map((m) => m.name).join(", ")}.`,
    };
  }

  return {
    ok: false,
    error: `Участник «${rawName}» сейчас не найден среди подключённых в комнате.`,
  };
}

export async function getRoomLiveState(
  meeting: MeetingRow,
  actor: VerifiedMeetingActor,
): Promise<RoomControlResult> {
  if (actor.tier === "external") {
    return {
      ok: false,
      statusCode: 403,
      summary: "Внешним участникам недоступно управление комнатой",
      error: "Forbidden for external guests",
    };
  }

  const [participants, activeRecRows, waitingLobby] = await Promise.all([
    listLivekitParticipants(meeting.livekitRoomName),
    db
      .select({
        id: recordings.id,
        mode: recordings.mode,
        status: recordings.status,
        createdAt: recordings.createdAt,
      })
      .from(recordings)
      .where(
        and(
          eq(recordings.callSessionId, meeting.id),
          inArray(recordings.status, ["starting", "active"]),
        ),
      )
      .orderBy(desc(recordings.createdAt))
      .limit(1),
    db
      .select({
        id: lobbyRequests.id,
        displayName: lobbyRequests.displayName,
        createdAt: lobbyRequests.createdAt,
      })
      .from(lobbyRequests)
      .where(and(eq(lobbyRequests.callSessionId, meeting.id), eq(lobbyRequests.status, "waiting")))
      .orderBy(asc(lobbyRequests.createdAt)),
  ]);

  const humans = participants.filter((p) => !p.isAiAgent);
  const activeRec = activeRecRows[0] ?? null;

  return {
    ok: true,
    summary: `В комнате «${meeting.title}» сейчас участников: ${humans.length}${activeRec ? ", идёт запись" : ""}${waitingLobby.length > 0 ? `, в ожидании: ${waitingLobby.length}` : ""}`,
    meeting: {
      id: meeting.id,
      title: meeting.title,
      status: meeting.status,
      lobbyEnabled: meeting.lobbyEnabled,
      allowExternalGuests: meeting.allowExternalGuests,
      recordingMode: meeting.recordingMode,
    },
    activeRecording: activeRec
      ? {
          id: activeRec.id,
          mode: activeRec.mode,
          status: activeRec.status,
          startedAt: activeRec.createdAt.toISOString(),
        }
      : null,
    participants: humans,
    lobbyRequests: waitingLobby.map((r) => ({
      id: r.id,
      displayName: r.displayName,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

export async function controlRoomRecording(
  meeting: MeetingRow,
  actor: VerifiedMeetingActor,
  input: ConnectorRoomRecordingInput,
): Promise<RoomControlResult> {
  if (actor.tier === "external") {
    return {
      ok: false,
      statusCode: 403,
      summary: "Внешним участникам запрещено управлять записью встречи",
      error: "Forbidden for external guests",
    };
  }

  if (meeting.status === "ended") {
    return {
      ok: false,
      statusCode: 409,
      summary: "Встреча уже завершена",
      error: "Meeting already ended",
    };
  }

  if (input.action === "start") {
    const [existingActiveRec] = await db
      .select({ id: recordings.id, mode: recordings.mode })
      .from(recordings)
      .where(
        and(
          eq(recordings.callSessionId, meeting.id),
          inArray(recordings.status, ["starting", "active"]),
        ),
      )
      .limit(1);

    if (existingActiveRec) {
      return {
        ok: true,
        alreadyActive: true,
        recordingId: existingActiveRec.id,
        mode: existingActiveRec.mode,
        summary: "Запись этой встречи уже запущена",
      };
    }

    const mode: RecordingMode = input.mode ?? meeting.recordingMode ?? "audio_video";
    if (actor.userId) {
      const quotaCheck = await checkRecordingQuota({ userId: actor.userId, mode });
      if (!quotaCheck.ok) {
        return {
          ok: false,
          statusCode: quotaCheck.status,
          summary: quotaCheck.error,
          error: quotaCheck.error,
        };
      }
    }

    const ext = mode === "audio_only" ? "mp3" : "mp4";
    const s3Key = `recordings/${meeting.id}/${Date.now()}.${ext}`;

    try {
      const { egressId } = await startMeetingRecording({
        roomName: meeting.livekitRoomName,
        s3Key,
        mode,
      });

      const [rec] = await db
        .insert(recordings)
        .values({
          callSessionId: meeting.id,
          egressId,
          mode,
          status: "active",
          s3Key,
          startedById: actor.userId ?? meeting.createdById,
        })
        .returning();

      getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:recording", {
        meetingId: meeting.id,
        recordingId: rec!.id,
        mode,
        status: "active",
      });

      const modeLabel = mode === "audio_only" ? "только звук" : "видео + звук";
      await postSystemMessage(
        meeting.conversationId,
        `Запись встречи (${modeLabel}) запущена по запросу ${actor.displayName} через Плюшкина.`,
      );

      void recordAuditLog({
        actorId: actor.userId,
        actorName: actor.displayName,
        actorRole: "ai_agent",
        action: "ai_agent.room.recording_started",
        targetType: "recording",
        targetId: rec!.id,
        summary: `Плюшкин запустил запись (${modeLabel}) по запросу ${actor.displayName}`,
        metadata: {
          meetingId: meeting.id,
          tier: actor.tier,
          mode,
          s3Key,
          reason: input.reason ?? null,
        },
      });

      return {
        ok: true,
        recordingId: rec!.id,
        mode,
        summary: `Запись встречи (${modeLabel}) запущена`,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        statusCode: 502,
        summary: "Не удалось запустить сервер записи LiveKit Egress",
        error: detail,
      };
    }
  }

  // action === "stop"
  const [activeRec] = await db
    .select()
    .from(recordings)
    .where(
      and(
        eq(recordings.callSessionId, meeting.id),
        inArray(recordings.status, ["starting", "active"]),
      ),
    )
    .orderBy(desc(recordings.createdAt))
    .limit(1);

  if (!activeRec) {
    return {
      ok: false,
      statusCode: 404,
      summary: "Активная запись встречи не найдена",
      error: "No active recording",
    };
  }

  try {
    await stopMeetingRecording(activeRec.egressId);
  } catch {
    // Egress мог уже остановиться
  }

  const completedAt = new Date();
  const durationSec = Math.max(
    0,
    Math.round((completedAt.getTime() - activeRec.createdAt.getTime()) / 1000),
  );
  const sizeBytes = await headObjectSizeFromS3(activeRec.s3Key);

  const [updatedRec] = await db
    .update(recordings)
    .set({
      status: "completed",
      completedAt,
      durationSec,
      ...(sizeBytes !== null ? { sizeBytes } : {}),
    })
    .where(eq(recordings.id, activeRec.id))
    .returning();

  getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:recording", {
    meetingId: meeting.id,
    recordingId: null,
    mode: null,
    status: "completed",
  });

  await postSystemMessage(
    meeting.conversationId,
    `Запись остановлена по запросу ${actor.displayName} через Плюшкина. Файл сохранён в S3.`,
  );

  void recordAuditLog({
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: "ai_agent",
    action: "ai_agent.room.recording_stopped",
    targetType: "recording",
    targetId: activeRec.id,
    summary: `Плюшкин остановил запись по запросу ${actor.displayName}`,
    metadata: {
      meetingId: meeting.id,
      tier: actor.tier,
      durationSec,
      reason: input.reason ?? null,
    },
  });

  if (updatedRec) {
    void dispatchRecordingReadyWebhooks(meeting, updatedRec).catch(() => {});
  }

  return {
    ok: true,
    recordingId: activeRec.id,
    durationSec,
    summary: `Запись встречи остановлена (${durationSec} сек)`,
  };
}

export async function controlRoomModeration(
  meeting: MeetingRow,
  actor: VerifiedMeetingActor,
  input: ConnectorRoomModerateInput,
): Promise<RoomControlResult> {
  if (actor.tier === "external") {
    return {
      ok: false,
      statusCode: 403,
      summary: "Внешним участникам запрещена модерация комнаты",
      error: "Forbidden for external guests",
    };
  }

  const participants = await listLivekitParticipants(meeting.livekitRoomName);

  if (input.action === "mute_all") {
    const exceptList: string[] = [];
    if (actor.identity) exceptList.push(actor.identity);

    if (actor.tier === "internal") {
      const organizerIdentities = await getOrganizerIdentitiesForMeeting(
        meeting,
        participants.map((p) => p.identity),
      );
      exceptList.push(...organizerIdentities);
    }

    const mutedCount = await muteAllLivekitAudio(meeting.livekitRoomName, exceptList);

    await postSystemMessage(
      meeting.conversationId,
      `Плюшкин выключил микрофоны участникам (${mutedCount}) по запросу ${actor.displayName}.`,
    );

    void recordAuditLog({
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: "ai_agent",
      action: "ai_agent.room.mute_all",
      targetType: "meeting",
      targetId: meeting.id,
      summary: `Плюшкин выключил микрофоны всем (${mutedCount}) по запросу ${actor.displayName}`,
      metadata: {
        tier: actor.tier,
        mutedCount,
        reason: input.reason ?? null,
      },
    });

    return {
      ok: true,
      mutedCount,
      summary:
        mutedCount > 0
          ? `Выключил микрофоны у ${mutedCount} участников`
          : "Активные микрофоны в комнате не обнаружены",
    };
  }

  const resolved = resolveRoomParticipantTarget(participants, {
    targetIdentity: input.targetIdentity,
    targetName: input.targetName,
  });

  if (!resolved.ok) {
    return {
      ok: false,
      statusCode: 404,
      summary: resolved.error,
      error: resolved.error,
    };
  }

  const target = resolved.participant;
  if (input.action === "kick" && actor.identity && target.identity === actor.identity) {
    return {
      ok: false,
      statusCode: 400,
      summary: "Нельзя удалить самого себя из комнаты через агента",
      error: "Cannot self-kick",
    };
  }

  const protection = await isProtectedMeetingTarget(meeting, target.identity);
  if (protection.isAgent) {
    return {
      ok: false,
      statusCode: 403,
      summary: "Нельзя применить модерацию к ИИ-агенту",
      error: "Cannot moderate AI agent",
    };
  }
  if (actor.tier === "internal" && protection.isProtected) {
    return {
      ok: false,
      statusCode: 403,
      summary: `Недостаточно прав: нельзя применить «${input.action}» к организатору или администратору`,
      error: "Internal user cannot moderate organizer or admin",
    };
  }

  let summary = "";
  switch (input.action) {
    case "mute_audio": {
      await muteLivekitParticipantAudio(meeting.livekitRoomName, target.identity);
      summary = `Выключил микрофон участнику ${target.name}`;
      break;
    }
    case "mute_video": {
      await muteLivekitParticipantVideo(meeting.livekitRoomName, target.identity);
      summary = `Выключил камеру и демонстрацию участнику ${target.name}`;
      break;
    }
    case "kick": {
      await removeLivekitParticipant(meeting.livekitRoomName, target.identity);
      summary = `Удалил участника ${target.name} из комнаты`;
      break;
    }
    case "restrict_publish": {
      await muteLivekitParticipantAudio(meeting.livekitRoomName, target.identity);
      await muteLivekitParticipantVideo(meeting.livekitRoomName, target.identity);
      await updateLivekitParticipantPermissions(meeting.livekitRoomName, target.identity, {
        canPublish: false,
      });
      summary = `Запретил публикацию аудио и видео участнику ${target.name}`;
      break;
    }
    case "allow_publish": {
      await updateLivekitParticipantPermissions(meeting.livekitRoomName, target.identity, {
        canPublish: true,
      });
      summary = `Разрешил публикацию аудио и видео участнику ${target.name}`;
      break;
    }
  }

  await postSystemMessage(
    meeting.conversationId,
    `Плюшкин: ${summary} (по запросу ${actor.displayName}).`,
  );

  void recordAuditLog({
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: "ai_agent",
    action: `ai_agent.room.${input.action}`,
    targetType: "meeting",
    targetId: meeting.id,
    summary: `Плюшкин: ${summary} (${actor.displayName})`,
    metadata: {
      tier: actor.tier,
      targetIdentity: target.identity,
      targetName: target.name,
      reason: input.reason ?? null,
    },
  });

  return {
    ok: true,
    targetIdentity: target.identity,
    targetName: target.name,
    action: input.action,
    summary,
  };
}

export async function controlRoomLobby(
  meeting: MeetingRow,
  actor: VerifiedMeetingActor,
  input: ConnectorRoomLobbyInput,
): Promise<RoomControlResult> {
  if (actor.tier === "external") {
    return {
      ok: false,
      statusCode: 403,
      summary: "Внешним участникам недоступно управление комнатой ожидания",
      error: "Forbidden for external guests",
    };
  }

  const waiting = await db
    .select()
    .from(lobbyRequests)
    .where(and(eq(lobbyRequests.callSessionId, meeting.id), eq(lobbyRequests.status, "waiting")))
    .orderBy(asc(lobbyRequests.createdAt));

  if (input.action === "list") {
    return {
      ok: true,
      requests: waiting.map((r) => ({
        id: r.id,
        displayName: r.displayName,
        createdAt: r.createdAt.toISOString(),
      })),
      summary:
        waiting.length > 0
          ? `В комнате ожидания: ${waiting.map((w) => w.displayName).join(", ")}`
          : "Комната ожидания пуста",
    };
  }

  if (waiting.length === 0) {
    return {
      ok: true,
      processed: 0,
      summary: "В комнате ожидания сейчас никого нет",
    };
  }

  const io = getSocketServer();

  if (input.action === "admit_all") {
    const admittedNames: string[] = [];
    for (const row of waiting) {
      const guestIdentity = row.guestIdentity ?? `guest:${randomBytes(6).toString("hex")}`;
      const [updated] = await db
        .update(lobbyRequests)
        .set({ status: "admitted", guestIdentity, resolvedAt: new Date() })
        .where(and(eq(lobbyRequests.id, row.id), eq(lobbyRequests.status, "waiting")))
        .returning();
      if (!updated) continue;

      const session = await issueGuestJoinSession(meeting, row.displayName, guestIdentity);
      io?.to(`lobby:${row.id}`).emit("lobby:admitted", session);
      io?.to(`meeting-host:${meeting.id}`).emit("meeting:lobby_resolved", {
        meetingId: meeting.id,
        requestId: row.id,
        status: "admitted",
      });
      admittedNames.push(row.displayName);
    }

    if (admittedNames.length > 0) {
      await postSystemMessage(
        meeting.conversationId,
        `Плюшкин допустил(а) гостей из комнаты ожидания (${admittedNames.join(", ")}) по запросу ${actor.displayName}.`,
      );
      void recordAuditLog({
        actorId: actor.userId,
        actorName: actor.displayName,
        actorRole: "ai_agent",
        action: "ai_agent.room.lobby_admit_all",
        targetType: "meeting",
        targetId: meeting.id,
        summary: `Плюшкин допустил из лобби: ${admittedNames.join(", ")}`,
        metadata: { tier: actor.tier, admittedNames, reason: input.reason ?? null },
      });
    }

    return {
      ok: true,
      processed: admittedNames.length,
      admittedNames,
      summary: `Впустил из комнаты ожидания: ${admittedNames.join(", ")}`,
    };
  }

  let targetRow = input.requestId ? waiting.find((w) => w.id === input.requestId) : undefined;
  if (!targetRow && input.guestName) {
    const q = normalizeNameForSearch(input.guestName);
    targetRow = waiting.find((w) => normalizeNameForSearch(w.displayName).includes(q));
  }
  if (!targetRow && waiting.length === 1 && !input.guestName && !input.requestId) {
    targetRow = waiting[0];
  }

  if (!targetRow) {
    return {
      ok: false,
      statusCode: 404,
      summary: "Подходящий запрос в комнате ожидания не найден",
      error: "Lobby request not found",
    };
  }

  if (input.action === "admit") {
    const guestIdentity = targetRow.guestIdentity ?? `guest:${randomBytes(6).toString("hex")}`;
    const [updated] = await db
      .update(lobbyRequests)
      .set({ status: "admitted", guestIdentity, resolvedAt: new Date() })
      .where(and(eq(lobbyRequests.id, targetRow.id), eq(lobbyRequests.status, "waiting")))
      .returning();

    if (!updated) {
      return {
        ok: false,
        statusCode: 404,
        summary: "Запрос в комнате ожидания уже обработан",
        error: "Already resolved",
      };
    }

    const session = await issueGuestJoinSession(meeting, targetRow.displayName, guestIdentity);
    io?.to(`lobby:${targetRow.id}`).emit("lobby:admitted", session);
    io?.to(`meeting-host:${meeting.id}`).emit("meeting:lobby_resolved", {
      meetingId: meeting.id,
      requestId: targetRow.id,
      status: "admitted",
    });

    await postSystemMessage(
      meeting.conversationId,
      `Плюшкин допустил(а) гостя «${targetRow.displayName}» из комнаты ожидания (по запросу ${actor.displayName}).`,
    );
    void recordAuditLog({
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: "ai_agent",
      action: "ai_agent.room.lobby_admit",
      targetType: "meeting",
      targetId: meeting.id,
      summary: `Плюшкин допустил гостя «${targetRow.displayName}» из лобби`,
      metadata: { tier: actor.tier, requestId: targetRow.id, reason: input.reason ?? null },
    });

    return {
      ok: true,
      requestId: targetRow.id,
      guestName: targetRow.displayName,
      summary: `Впустил гостя ${targetRow.displayName} во встречу`,
    };
  }

  // action === "reject"
  const [rejected] = await db
    .update(lobbyRequests)
    .set({ status: "rejected", resolvedAt: new Date() })
    .where(and(eq(lobbyRequests.id, targetRow.id), eq(lobbyRequests.status, "waiting")))
    .returning();

  if (!rejected) {
    return {
      ok: false,
      statusCode: 404,
      summary: "Запрос в комнате ожидания уже обработан",
      error: "Already resolved",
    };
  }

  io?.to(`lobby:${targetRow.id}`).emit("lobby:rejected", {
    requestId: targetRow.id,
    reason: "Запрос отклонён модератором встречи",
  });
  io?.to(`meeting-host:${meeting.id}`).emit("meeting:lobby_resolved", {
    meetingId: meeting.id,
    requestId: targetRow.id,
    status: "rejected",
  });

  await postSystemMessage(
    meeting.conversationId,
    `Плюшкин отклонил(а) вход гостя «${targetRow.displayName}» (по запросу ${actor.displayName}).`,
  );
  void recordAuditLog({
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: "ai_agent",
    action: "ai_agent.room.lobby_reject",
    targetType: "meeting",
    targetId: meeting.id,
    summary: `Плюшкин отклонил гостя «${targetRow.displayName}» в лобби`,
    metadata: { tier: actor.tier, requestId: targetRow.id, reason: input.reason ?? null },
  });

  return {
    ok: true,
    requestId: targetRow.id,
    guestName: targetRow.displayName,
    summary: `Отклонил запрос на вход от ${targetRow.displayName}`,
  };
}

export async function controlRoomSettings(
  meeting: MeetingRow,
  actor: VerifiedMeetingActor,
  input: ConnectorRoomSettingsInput,
): Promise<RoomControlResult> {
  if (actor.tier === "external") {
    return {
      ok: false,
      statusCode: 403,
      summary: "Внешним участникам запрещено менять настройки комнаты",
      error: "Forbidden for external guests",
    };
  }

  const updates: Partial<typeof callSessions.$inferInsert> = {};
  const convUpdates: Partial<typeof conversations.$inferInsert> = {};

  if (input.title !== undefined) {
    updates.title = input.title;
    convUpdates.title = input.title;
  }
  if (input.allowExternalGuests !== undefined) {
    updates.allowExternalGuests = input.allowExternalGuests;
    convUpdates.isExternalAllowed = input.allowExternalGuests;
    if (!input.allowExternalGuests) {
      updates.lobbyEnabled = false;
    }
  }
  if (input.lobbyEnabled !== undefined) {
    const effectiveExt =
      input.allowExternalGuests !== undefined
        ? input.allowExternalGuests
        : meeting.allowExternalGuests;
    updates.lobbyEnabled = effectiveExt ? input.lobbyEnabled : false;
  }

  if (Object.keys(updates).length === 0) {
    return {
      ok: false,
      statusCode: 400,
      summary: "Не переданы параметры для обновления комнаты",
      error: "No settings provided",
    };
  }

  const [updated] = await db
    .update(callSessions)
    .set(updates)
    .where(eq(callSessions.id, meeting.id))
    .returning();

  if (Object.keys(convUpdates).length > 0) {
    await db
      .update(conversations)
      .set(convUpdates)
      .where(eq(conversations.id, meeting.conversationId));
  }

  const nextMeeting = updated ?? meeting;

  getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:room_updated", {
    meetingId: meeting.id,
    title: nextMeeting.title,
    lobbyEnabled: nextMeeting.lobbyEnabled,
    allowExternalGuests: nextMeeting.allowExternalGuests,
    status: nextMeeting.status,
  });

  const parts = await db
    .select({ userId: meetingParticipants.userId })
    .from(meetingParticipants)
    .where(eq(meetingParticipants.callSessionId, meeting.id));
  const notifyIds = new Set<string>(parts.map((p) => p.userId));
  if (meeting.createdById) notifyIds.add(meeting.createdById);
  if (actor.userId) notifyIds.add(actor.userId);
  emitMeetingEventToUsers(notifyIds, "meeting:updated", meeting.id);

  const changes: string[] = [];
  if (input.title !== undefined) changes.push(`название «${nextMeeting.title}»`);
  if (input.lobbyEnabled !== undefined) {
    changes.push(nextMeeting.lobbyEnabled ? "комната ожидания включена" : "комната ожидания выключена");
  }
  if (input.allowExternalGuests !== undefined) {
    changes.push(nextMeeting.allowExternalGuests ? "гости разрешены" : "гости отключены");
  }
  const summary = `Обновил настройки комнаты: ${changes.join(", ")}`;

  await postSystemMessage(
    meeting.conversationId,
    `Плюшкин: ${summary} (по запросу ${actor.displayName}).`,
  );

  void recordAuditLog({
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: "ai_agent",
    action: "ai_agent.room.settings_updated",
    targetType: "meeting",
    targetId: meeting.id,
    summary: `Плюшкин: ${summary}`,
    metadata: {
      tier: actor.tier,
      title: nextMeeting.title,
      lobbyEnabled: nextMeeting.lobbyEnabled,
      allowExternalGuests: nextMeeting.allowExternalGuests,
      reason: input.reason ?? null,
    },
  });

  return {
    ok: true,
    meeting: {
      id: nextMeeting.id,
      title: nextMeeting.title,
      lobbyEnabled: nextMeeting.lobbyEnabled,
      allowExternalGuests: nextMeeting.allowExternalGuests,
    },
    summary,
  };
}

export async function controlRoomInviteColleague(
  meeting: MeetingRow,
  actor: VerifiedMeetingActor,
  input: ConnectorRoomInviteInput,
): Promise<RoomControlResult> {
  if (actor.tier === "external") {
    return {
      ok: false,
      statusCode: 403,
      summary: "Внешним участникам запрещено приглашать сотрудников",
      error: "Forbidden for external guests",
    };
  }

  if (meeting.status === "ended") {
    return {
      ok: false,
      statusCode: 409,
      summary: "Встреча уже завершена",
      error: "Meeting already ended",
    };
  }

  let targetUser:
    | { id: string; displayName: string; email: string | null }
    | undefined;

  if (input.userId) {
    const [row] = await db
      .select({ id: users.id, displayName: users.displayName, email: users.email })
      .from(users)
      .where(
        and(
          eq(users.id, input.userId),
          ne(users.role, "guest"),
          eq(users.isBlocked, false),
        ),
      )
      .limit(1);
    targetUser = row;
  } else if (input.query?.trim()) {
    const q = normalizeNameForSearch(input.query);
    const stem = q.length >= 4 && /[аяуеюыи]$/.test(q) ? q.slice(0, -1) : q;
    const rows = await db
      .select({ id: users.id, displayName: users.displayName, email: users.email })
      .from(users)
      .where(and(ne(users.role, "guest"), eq(users.isBlocked, false)))
      .limit(200);

    const exact = rows.filter((u) => normalizeNameForSearch(u.displayName) === q);
    const matches =
      exact.length > 0
        ? exact
        : rows.filter((u) => {
            const nameNorm = normalizeNameForSearch(u.displayName);
            const emailNorm = (u.email ?? "").toLowerCase();
            if (nameNorm.includes(q) || emailNorm.includes(q)) return true;
            if (stem.length >= 3) {
              return nameNorm.split(" ").some((w) => w.startsWith(stem));
            }
            return false;
          });

    if (matches.length > 1) {
      return {
        ok: false,
        statusCode: 400,
        summary: `Найдено несколько сотрудников: ${matches.slice(0, 5).map((m) => m.displayName).join(", ")}. Уточните имя.`,
        error: "Ambiguous user query",
      };
    }
    targetUser = matches[0];
  }

  if (!targetUser) {
    return {
      ok: false,
      statusCode: 404,
      summary: "Сотрудник не найден для приглашения",
      error: "Employee not found",
    };
  }

  const candidateInviterId = actor.userId ?? meeting.createdById;
  let inviter: { id: string; displayName: string } | undefined;
  if (candidateInviterId) {
    const [row] = await db
      .select({ id: users.id, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, candidateInviterId))
      .limit(1);
    inviter = row;
  }

  if (!inviter) {
    return {
      ok: false,
      statusCode: 400,
      summary: "Не удалось определить инициатора вызова",
      error: "Missing inviter user",
    };
  }

  const invites = await dispatchMeetingCallInvites({
    call: meeting,
    inviterId: inviter.id,
    inviterName: `${inviter.displayName} (через Плюшкина)`,
    targetUsers: [{ id: targetUser.id }],
    withVideo: input.withVideo ?? true,
  });

  await postSystemMessage(
    meeting.conversationId,
    `Плюшкин отправил(а) входящий вызов сотруднику ${targetUser.displayName} (по запросу ${actor.displayName}).`,
  );

  void recordAuditLog({
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: "ai_agent",
    action: "ai_agent.room.invite_colleague",
    targetType: "meeting",
    targetId: meeting.id,
    summary: `Плюшкин пригласил ${targetUser.displayName} на встречу`,
    metadata: {
      tier: actor.tier,
      inviteeId: targetUser.id,
      inviteeName: targetUser.displayName,
      reason: input.reason ?? null,
    },
  });

  return {
    ok: true,
    inviteId: invites[0]?.id ?? null,
    inviteeName: targetUser.displayName,
    summary: `Отправил входящий вызов сотруднику ${targetUser.displayName}`,
  };
}

export async function controlRoomEndMeeting(
  meeting: MeetingRow,
  actor: VerifiedMeetingActor,
  input: ConnectorRoomEndInput,
): Promise<RoomControlResult> {
  if (actor.tier !== "organizer") {
    return {
      ok: false,
      statusCode: 403,
      summary: "Завершить встречу для всех может только организатор или администратор",
      error: "Only organizer can end the meeting",
    };
  }

  if (meeting.status === "ended") {
    return {
      ok: true,
      alreadyEnded: true,
      summary: "Встреча уже завершена",
    };
  }

  const endedAt = new Date();
  const [updatedMeeting] = await db
    .update(callSessions)
    .set({ status: "ended", endedAt })
    .where(eq(callSessions.id, meeting.id))
    .returning();

  await cancelAllRingingInvitesForCall(meeting);

  const activeSessions = await db
    .select({
      session: aiAgentSessions,
      agent: aiAgents,
    })
    .from(aiAgentSessions)
    .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
    .where(
      and(
        eq(aiAgentSessions.callSessionId, meeting.id),
        ne(aiAgentSessions.status, "disconnected"),
      ),
    );

  for (const row of activeSessions) {
    await removeLivekitParticipant(meeting.livekitRoomName, row.session.livekitIdentity).catch(() => {});
    await db
      .update(aiAgentSessions)
      .set({ status: "disconnected", endedAt })
      .where(eq(aiAgentSessions.id, row.session.id));

    getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:agent_status", {
      meetingId: meeting.id,
      sessionId: row.session.id,
      agentId: row.agent.id,
      displayName: row.agent.displayName,
      mode: row.session.mode,
      status: "disconnected",
    });
  }

  const [activeRec] = await db
    .select()
    .from(recordings)
    .where(
      and(
        eq(recordings.callSessionId, meeting.id),
        inArray(recordings.status, ["starting", "active"]),
      ),
    )
    .limit(1);

  if (activeRec) {
    try {
      await stopMeetingRecording(activeRec.egressId);
    } catch {
      // Ignore
    }
    const durationSec = Math.max(
      0,
      Math.round((endedAt.getTime() - activeRec.createdAt.getTime()) / 1000),
    );
    const sizeBytes = await headObjectSizeFromS3(activeRec.s3Key);
    const [completedRec] = await db
      .update(recordings)
      .set({
        status: "completed",
        completedAt: endedAt,
        durationSec,
        ...(sizeBytes !== null ? { sizeBytes } : {}),
      })
      .where(eq(recordings.id, activeRec.id))
      .returning();

    getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:recording", {
      meetingId: meeting.id,
      recordingId: null,
      mode: null,
      status: "completed",
    });

    if (completedRec) {
      void dispatchRecordingReadyWebhooks(updatedMeeting ?? meeting, completedRec).catch(() => {});
    }
  }

  await deleteLivekitRoom(meeting.livekitRoomName);

  getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:room_updated", {
    meetingId: meeting.id,
    title: meeting.title,
    lobbyEnabled: meeting.lobbyEnabled,
    allowExternalGuests: meeting.allowExternalGuests,
    status: "ended",
  });

  const webhooksDispatched = await dispatchCallEndedWebhooks(
    updatedMeeting ?? meeting,
    "host_ended",
  );

  await postSystemMessage(
    meeting.conversationId,
    `Встреча завершена по команде ${actor.displayName} через Плюшкина.`,
  );

  void recordAuditLog({
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: "ai_agent",
    action: "ai_agent.room.meeting_ended",
    targetType: "meeting",
    targetId: meeting.id,
    summary: `Плюшкин завершил встречу «${meeting.title}» по команде организатора ${actor.displayName}`,
    metadata: { webhooksDispatched, reason: input.reason ?? null },
  });

  return {
    ok: true,
    status: "ended",
    endedAt: endedAt.toISOString(),
    summary: `Встреча «${meeting.title}» завершена для всех участников`,
  };
}
