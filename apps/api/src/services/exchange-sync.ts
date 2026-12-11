import { and, eq, inArray, sql } from "drizzle-orm";
import {
  computeMailThreadKey,
  DEFAULT_EXCHANGE_MAIL_SETTINGS,
  exchangeMailSettingsSchema,
  type ExchangeAccountDTO,
  type ExchangeNotifyMode,
} from "@lsm/shared";
import { decryptSecret, encryptSecret } from "@lsm/shared/crypto";
import { db } from "../db/index.js";
import {
  callSessions,
  exchangeAccounts,
  exchangeExternalEvents,
  exchangeMailFolders,
  exchangeMailMessages,
  exchangeMeetingLinks,
  meetingParticipants,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { getSocketServer } from "../realtime/socket.js";
import {
  escapeXml,
  ewsCreateCalendarItem,
  ewsDeleteCalendarItem,
  ewsDeleteCalendarOccurrence,
  ewsFindCalendarEvents,
  ewsFindMailMessages,
  ewsListMailFolders,
  ewsUpdateCalendarItem,
  ewsUpdateCalendarOccurrence,
  type EwsCalendarItemInput,
  type EwsConnectionConfig,
  type EwsDeleteSendMode,
  type EwsUpdateSendMode,
} from "./ews.js";

export function getExchangeEncryptionKey(): string {
  return env.EXCHANGE_ENCRYPTION_KEY ?? env.JWT_SECRET;
}

export function encryptExchangePassword(password: string): string {
  return encryptSecret(password, getExchangeEncryptionKey());
}

export function decryptExchangePassword(encrypted: string): string {
  return decryptSecret(encrypted, getExchangeEncryptionKey());
}

export function toExchangeAccountDto(
  row: typeof exchangeAccounts.$inferSelect,
): ExchangeAccountDTO {
  const parsedSettings = exchangeMailSettingsSchema.safeParse({
    ...DEFAULT_EXCHANGE_MAIL_SETTINGS,
    ...(row.mailSettings ?? {}),
  });
  return {
    id: row.id,
    ewsUrl: row.ewsUrl,
    email: row.email,
    username: row.username,
    authType: row.authType,
    allowSelfSignedTls: row.allowSelfSignedTls,
    syncCalendarEnabled: row.syncCalendarEnabled,
    pushMeetingsEnabled: row.pushMeetingsEnabled,
    syncMailEnabled: row.syncMailEnabled,
    mailSettings: parsedSettings.success ? parsedSettings.data : DEFAULT_EXCHANGE_MAIL_SETTINGS,
    status: row.status,
    lastError: row.lastError ?? null,
    lastCalendarSyncAt: row.lastCalendarSyncAt?.toISOString() ?? null,
    lastMailSyncAt: row.lastMailSyncAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function accountRowToEwsConfig(
  row: typeof exchangeAccounts.$inferSelect,
): EwsConnectionConfig {
  return {
    ewsUrl: row.ewsUrl,
    username: row.username,
    password: decryptExchangePassword(row.encryptedPassword),
    authType: row.authType,
    allowSelfSignedTls: row.allowSelfSignedTls,
  };
}

function buildMeetingHtmlBody(
  meeting: typeof callSessions.$inferSelect,
  joinUrl: string,
): string {
  const parts: string[] = [];
  if (meeting.description?.trim()) {
    const escapedDesc = escapeXml(meeting.description.trim()).replace(/\n/g, "<br/>");
    parts.push(`<p>${escapedDesc}</p>`);
  }
  parts.push(
    `<p><strong>Подключиться к встрече в LSM.Comms:</strong><br/><a href="${escapeXml(joinUrl)}">${escapeXml(joinUrl)}</a></p>`,
  );
  parts.push(`<p style="color:#64748b;font-size:12px;">Код комнаты: ${escapeXml(meeting.inviteSlug)}</p>`);
  return `<html><body>${parts.join("")}</body></html>`;
}

export function resolveAntiSpamUpdateMode(params: {
  notifyMode?: ExchangeNotifyMode;
  scheduleChanged: boolean;
  contentChanged: boolean;
  participantsChanged: boolean;
  hasAttendees: boolean;
}): EwsUpdateSendMode | "SKIP" {
  const { notifyMode = "auto", scheduleChanged, contentChanged, participantsChanged, hasAttendees } =
    params;

  // Если изменились только внутренние политики LSM (права записи/транскрипта, лобби, гости) —
  // НЕ трогаем Exchange и НЕ рассылаем никаких писем!
  if (!scheduleChanged && !contentChanged && !participantsChanged) {
    return "SKIP";
  }
  if (!hasAttendees || notifyMode === "none") {
    return "SendToNone";
  }
  if (notifyMode === "changed_only") {
    return "SendToChangedAndSaveCopy";
  }
  if (notifyMode === "all") {
    return "SendToAllAndSaveCopy";
  }
  // notifyMode === "auto":
  // Если поменялся только список участников (время и тема прежние) — шлём приглашение ТОЛЬКО новым/удалённым!
  if (!scheduleChanged && !contentChanged && participantsChanged) {
    return "SendToChangedAndSaveCopy";
  }
  return "SendToAllAndSaveCopy";
}

export async function pushMeetingToExchangeForUser(
  userId: string,
  meetingId: string,
  options?: { force?: boolean; sendMode?: EwsUpdateSendMode },
): Promise<{ synced: boolean; error?: string; ewsItemId?: string; sendMode?: EwsUpdateSendMode }> {
  const [account] = await db
    .select()
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.userId, userId))
    .limit(1);

  if (!account || account.status === "disconnected") {
    return { synced: false };
  }
  if (!options?.force && !account.pushMeetingsEnabled) {
    return { synced: false };
  }

  const [meeting] = await db
    .select()
    .from(callSessions)
    .where(and(eq(callSessions.id, meetingId), eq(callSessions.kind, "meeting")))
    .limit(1);

  if (!meeting) {
    return { synced: false, error: "Встреча не найдена" };
  }

  const start = new Date(meeting.scheduledAt ?? meeting.createdAt);
  const end = new Date(start.getTime() + Math.max(5, meeting.durationMinutes || 60) * 60_000);
  const joinUrl = `${env.WEB_URL.replace(/\/$/, "")}/m/${meeting.inviteSlug}`;

  const participantRows = await db
    .select({
      email: users.email,
      userId: meetingParticipants.userId,
    })
    .from(meetingParticipants)
    .innerJoin(users, eq(meetingParticipants.userId, users.id))
    .where(eq(meetingParticipants.callSessionId, meeting.id));

  const internalEmails = participantRows
    .filter((p) => p.userId !== userId && p.email)
    .map((p) => p.email!.trim().toLowerCase());
  const externalEmails = Array.isArray(meeting.externalAttendeeEmails)
    ? meeting.externalAttendeeEmails.map((e) => e.trim().toLowerCase()).filter(Boolean)
    : [];
  const attendeeEmails = Array.from(new Set([...internalEmails, ...externalEmails])).filter(
    (email) => email !== account.email.toLowerCase(),
  );

  const payload: EwsCalendarItemInput = {
    subject: meeting.title,
    bodyHtml: buildMeetingHtmlBody(meeting, joinUrl),
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    location: joinUrl,
    attendeeEmails,
    recurrence: meeting.scheduledAt ? meeting.recurrence : null,
  };

  const config = accountRowToEwsConfig(account);

  const [existingLink] = await db
    .select()
    .from(exchangeMeetingLinks)
    .where(
      and(
        eq(exchangeMeetingLinks.callSessionId, meeting.id),
        eq(exchangeMeetingLinks.userId, userId),
      ),
    )
    .limit(1);

  const effectiveSendMode: EwsUpdateSendMode =
    options?.sendMode ?? (attendeeEmails.length > 0 ? "SendToAllAndSaveCopy" : "SendToNone");

  try {
    const result = existingLink
      ? await ewsUpdateCalendarItem(
          config,
          existingLink.ewsItemId,
          existingLink.ewsChangeKey,
          payload,
          effectiveSendMode,
        )
      : await ewsCreateCalendarItem(config, payload);

    if (existingLink) {
      await db
        .update(exchangeMeetingLinks)
        .set({
          ewsItemId: result.itemId,
          ewsChangeKey: result.changeKey,
          syncStatus: "synced",
          lastError: null,
          lastSyncedAt: new Date(),
        })
        .where(eq(exchangeMeetingLinks.id, existingLink.id));
    } else {
      await db
        .insert(exchangeMeetingLinks)
        .values({
          callSessionId: meeting.id,
          userId,
          ewsItemId: result.itemId,
          ewsChangeKey: result.changeKey,
          syncStatus: "synced",
          lastError: null,
        })
        .onConflictDoNothing();
    }

    getSocketServer()?.to(`user:${userId}`).emit("exchange:updated", { scope: "calendar" });
    return { synced: true, ewsItemId: result.itemId, sendMode: effectiveSendMode };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (existingLink) {
      await db
        .update(exchangeMeetingLinks)
        .set({ syncStatus: "error", lastError: msg, lastSyncedAt: new Date() })
        .where(eq(exchangeMeetingLinks.id, existingLink.id));
    }
    return { synced: false, error: msg };
  }
}

export async function pushOccurrenceUpdateToExchange(
  userId: string,
  meeting: typeof callSessions.$inferSelect,
  occurrenceIndex: number,
  updates: {
    startIso?: string;
    endIso?: string;
    title?: string;
    description?: string | null;
  },
  notifyMode: ExchangeNotifyMode = "auto",
): Promise<{ synced: boolean; sendMode?: EwsUpdateSendMode; error?: string }> {
  const [link] = await db
    .select()
    .from(exchangeMeetingLinks)
    .where(
      and(
        eq(exchangeMeetingLinks.callSessionId, meeting.id),
        eq(exchangeMeetingLinks.userId, userId),
      ),
    )
    .limit(1);

  if (!link) return { synced: false };

  const [account] = await db
    .select()
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.userId, userId))
    .limit(1);

  if (!account || account.status === "disconnected") return { synced: false };

  const sendMode: EwsUpdateSendMode =
    notifyMode === "none" ? "SendToNone" : "SendToAllAndSaveCopy";

  const joinUrl = `${env.WEB_URL.replace(/\/$/, "")}/m/${meeting.inviteSlug}`;
  const bodyHtml =
    updates.description !== undefined
      ? buildMeetingHtmlBody({ ...meeting, description: updates.description }, joinUrl)
      : undefined;

  try {
    await ewsUpdateCalendarOccurrence(
      accountRowToEwsConfig(account),
      link.ewsItemId,
      occurrenceIndex + 1,
      {
        ...(updates.title !== undefined ? { subject: updates.title } : {}),
        ...(bodyHtml !== undefined ? { bodyHtml } : {}),
        ...(updates.startIso !== undefined ? { startIso: updates.startIso } : {}),
        ...(updates.endIso !== undefined ? { endIso: updates.endIso } : {}),
      },
      sendMode,
    );
    return { synced: true, sendMode };
  } catch (err) {
    return { synced: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function pushOccurrenceCancelToExchange(
  userId: string,
  meetingId: string,
  occurrenceIndex: number,
  notifyMode: ExchangeNotifyMode = "auto",
): Promise<{ synced: boolean; sendMode?: EwsDeleteSendMode; error?: string }> {
  const [link] = await db
    .select()
    .from(exchangeMeetingLinks)
    .where(
      and(
        eq(exchangeMeetingLinks.callSessionId, meetingId),
        eq(exchangeMeetingLinks.userId, userId),
      ),
    )
    .limit(1);

  if (!link) return { synced: false };

  const [account] = await db
    .select()
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.userId, userId))
    .limit(1);

  if (!account || account.status === "disconnected") return { synced: false };

  const sendMode: EwsDeleteSendMode =
    notifyMode === "none" ? "SendToNone" : "SendToAllAndSaveCopy";

  try {
    await ewsDeleteCalendarOccurrence(
      accountRowToEwsConfig(account),
      link.ewsItemId,
      occurrenceIndex + 1,
      sendMode,
    );
    return { synced: true, sendMode };
  } catch (err) {
    return { synced: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteMeetingFromExchangeForAllLinks(
  meetingId: string,
  notifyMode: ExchangeNotifyMode = "auto",
): Promise<void> {
  const links = await db
    .select()
    .from(exchangeMeetingLinks)
    .where(eq(exchangeMeetingLinks.callSessionId, meetingId));

  if (links.length === 0) return;

  const userIds = Array.from(new Set(links.map((l) => l.userId)));
  const accounts = await db
    .select()
    .from(exchangeAccounts)
    .where(inArray(exchangeAccounts.userId, userIds));
  const accountByUser = new Map(accounts.map((a) => [a.userId, a]));

  const sendMode: EwsDeleteSendMode =
    notifyMode === "none" ? "SendToNone" : "SendToAllAndSaveCopy";

  for (const link of links) {
    const account = accountByUser.get(link.userId);
    if (!account || account.status === "disconnected") continue;
    try {
      const config = accountRowToEwsConfig(account);
      await ewsDeleteCalendarItem(config, link.ewsItemId, link.ewsChangeKey, sendMode);
    } catch {
      // Не блокируем удаление встречи в LSM.Comms, если Exchange временно недоступен
    }
  }
}

export async function syncUserCalendarFromExchange(
  userId: string,
): Promise<{ importedCount: number; skippedDuplicates: number }> {
  const [account] = await db
    .select()
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.userId, userId))
    .limit(1);

  if (!account || account.status === "disconnected") {
    throw new Error("Аккаунт Exchange не подключён");
  }

  const config = accountRowToEwsConfig(account);
  const now = Date.now();
  const rangeStart = new Date(now - 30 * 86_400_000).toISOString();
  const rangeEnd = new Date(now + 90 * 86_400_000).toISOString();

  try {
    const [ewsEvents, linkedRows] = await Promise.all([
      ewsFindCalendarEvents(config, rangeStart, rangeEnd),
      db
        .select({ ewsItemId: exchangeMeetingLinks.ewsItemId })
        .from(exchangeMeetingLinks)
        .where(eq(exchangeMeetingLinks.userId, userId)),
    ]);

    const linkedItemIds = new Set(linkedRows.map((r) => r.ewsItemId));

    const candidateSlugSet = new Set<string>();
    for (const ev of ewsEvents) {
      if (linkedItemIds.has(ev.ewsItemId)) continue;
      const slugMatch = `${ev.location ?? ""} ${ev.bodyPreview ?? ""}`.match(
        /\/m\/([a-z0-9-]{6,32})/i,
      );
      if (slugMatch?.[1]) {
        candidateSlugSet.add(slugMatch[1]);
      }
    }

    const candidateSlugs = Array.from(candidateSlugSet);
    const lsmMeetings =
      candidateSlugs.length > 0
        ? await db
            .select({ inviteSlug: callSessions.inviteSlug })
            .from(callSessions)
            .where(
              and(
                eq(callSessions.kind, "meeting"),
                inArray(callSessions.inviteSlug, candidateSlugs),
              ),
            )
        : [];
    const knownSlugs = new Set(lsmMeetings.map((m) => m.inviteSlug));

    const filteredEvents: typeof ewsEvents = [];
    let skippedDuplicates = 0;

    for (const ev of ewsEvents) {
      if (linkedItemIds.has(ev.ewsItemId)) {
        skippedDuplicates += 1;
        continue;
      }
      const slugMatch = `${ev.location ?? ""} ${ev.bodyPreview ?? ""}`.match(
        /\/m\/([a-z0-9-]{6,32})/i,
      );
      if (slugMatch?.[1] && knownSlugs.has(slugMatch[1])) {
        skippedDuplicates += 1;
        continue;
      }
      filteredEvents.push(ev);
    }

    // Replace cached external events for this user with fresh snapshot atomically
    await db.transaction(async (tx) => {
      await tx
        .delete(exchangeExternalEvents)
        .where(eq(exchangeExternalEvents.userId, userId));

      if (filteredEvents.length > 0) {
        await tx
          .insert(exchangeExternalEvents)
          .values(
            filteredEvents.map((ev) => ({
              userId,
              ewsItemId: ev.ewsItemId,
              ewsChangeKey: ev.ewsChangeKey,
              subject: ev.subject,
              bodyPreview: ev.bodyPreview,
              location: ev.location,
              organizerName: ev.organizerName,
              organizerEmail: ev.organizerEmail,
              startAt: new Date(ev.startAt),
              endAt: new Date(ev.endAt),
              isAllDay: ev.isAllDay,
              isRecurring: ev.isRecurring,
              isCancelled: ev.isCancelled,
              myResponseType: ev.myResponseType,
              attendees: ev.attendees,
              syncedAt: new Date(),
            })),
          )
          .onConflictDoNothing();
      }
    });

    await db
      .update(exchangeAccounts)
      .set({
        status: "connected",
        lastError: null,
        lastCalendarSyncAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(exchangeAccounts.id, account.id));

    getSocketServer()?.to(`user:${userId}`).emit("exchange:updated", { scope: "calendar" });
    return { importedCount: filteredEvents.length, skippedDuplicates };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db
      .update(exchangeAccounts)
      .set({ status: "error", lastError: msg, updatedAt: new Date() })
      .where(eq(exchangeAccounts.id, account.id));
    throw err;
  }
}

const SYSTEM_FOLDER_DISPLAY_NAMES = new Set([
  "inbox",
  "входящие",
  "sent items",
  "отправленные",
  "drafts",
  "черновики",
  "deleted items",
  "удаленные",
  "удалённые",
  "junk email",
  "junk e-mail",
  "нежелательная почта",
  "спам",
  "archive",
  "архив",
  "outbox",
  "исходящие",
  "calendar",
  "календарь",
  "contacts",
  "контакты",
  "tasks",
  "задачи",
  "notes",
  "заметки",
  "journal",
  "журнал",
  "conversation history",
  "conversation action settings",
  "настройка быстрых действий",
  "quick step settings",
  "sync issues",
  "rss feeds",
  "rss subscriptions",
  "yammer root",
  "files",
  "scheduled",
]);

export async function syncUserMailFromExchange(
  userId: string,
): Promise<{ inboxCount: number; sentCount: number }> {
  const [account] = await db
    .select()
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.userId, userId))
    .limit(1);

  if (!account || account.status === "disconnected") {
    throw new Error("Аккаунт Exchange не подключён");
  }

  const config = accountRowToEwsConfig(account);

  try {
    const [inboxItems, sentItems, draftsItems, archiveItems, junkItems, deletedItems, remoteFolders] =
      await Promise.all([
        ewsFindMailMessages(config, "inbox", 50),
        ewsFindMailMessages(config, "sentitems", 40),
        ewsFindMailMessages(config, "drafts", 20).catch(() => []),
        ewsFindMailMessages(config, "archive", 30).catch(() => []),
        ewsFindMailMessages(config, "junkemail", 20).catch(() => []),
        ewsFindMailMessages(config, "deleteditems", 20).catch(() => []),
        ewsListMailFolders(config).catch(() => []),
      ]);

    // Sync custom folders discovered on Exchange server
    const customFolderRows = await db
      .select()
      .from(exchangeMailFolders)
      .where(and(eq(exchangeMailFolders.userId, userId), eq(exchangeMailFolders.kind, "custom")));

    const existingByEwsId = new Map(
      customFolderRows.filter((f) => f.ewsFolderId).map((f) => [f.ewsFolderId!, f]),
    );

    const syncedCustomFolders: Array<{ folderKey: string; ewsFolderId: string }> = [];
    const foldersToUpsert = new Map<
      string,
      { folderKey: string; ewsFolderId: string; ewsChangeKey: string | null; name: string }
    >();
    const folderUpdates: Promise<unknown>[] = [];

    for (const rf of remoteFolders) {
      if (SYSTEM_FOLDER_DISPLAY_NAMES.has(rf.displayName.trim().toLowerCase())) continue;
      const existing = existingByEwsId.get(rf.ewsFolderId);
      if (existing) {
        if (existing.name !== rf.displayName) {
          folderUpdates.push(
            db
              .update(exchangeMailFolders)
              .set({ name: rf.displayName, ewsChangeKey: rf.ewsChangeKey, updatedAt: new Date() })
              .where(eq(exchangeMailFolders.id, existing.id)),
          );
        }
        syncedCustomFolders.push({ folderKey: existing.folderKey, ewsFolderId: rf.ewsFolderId });
      } else {
        const folderKey = `ews:${rf.ewsFolderId.slice(0, 120)}`;
        if (!foldersToUpsert.has(folderKey)) {
          foldersToUpsert.set(folderKey, {
            folderKey,
            ewsFolderId: rf.ewsFolderId,
            ewsChangeKey: rf.ewsChangeKey,
            name: rf.displayName,
          });
          syncedCustomFolders.push({ folderKey, ewsFolderId: rf.ewsFolderId });
        }
      }
    }

    if (folderUpdates.length > 0) {
      await Promise.all(folderUpdates);
    }
    if (foldersToUpsert.size > 0) {
      const nowFolderSync = new Date();
      await db
        .insert(exchangeMailFolders)
        .values(
          Array.from(foldersToUpsert.values()).map((f) => ({
            userId,
            folderKey: f.folderKey,
            ewsFolderId: f.ewsFolderId,
            ewsChangeKey: f.ewsChangeKey,
            name: f.name,
            kind: "custom" as const,
            systemType: null,
          })),
        )
        .onConflictDoUpdate({
          target: [exchangeMailFolders.userId, exchangeMailFolders.folderKey],
          set: {
            name: sql`excluded.name`,
            ewsChangeKey: sql`excluded.ews_change_key`,
            updatedAt: nowFolderSync,
          },
        });
    }

    const customItemsNested = await Promise.all(
      syncedCustomFolders.slice(0, 15).map((cf) =>
        ewsFindMailMessages(config, cf.folderKey, 30, cf.ewsFolderId).catch(() => []),
      ),
    );

    const rawAllItems = [
      ...inboxItems,
      ...sentItems,
      ...draftsItems,
      ...archiveItems,
      ...junkItems,
      ...deletedItems,
      ...customItemsNested.flat(),
    ];

    // Deduplicate by ewsItemId preserving priority (inbox/sentitems first)
    const seenItemIds = new Set<string>();
    const allItems = rawAllItems.filter((item) => {
      if (seenItemIds.has(item.ewsItemId)) return false;
      seenItemIds.add(item.ewsItemId);
      return true;
    });

    const MAIL_UPSERT_BATCH_SIZE = 50;
    const syncedAt = new Date();
    for (let i = 0; i < allItems.length; i += MAIL_UPSERT_BATCH_SIZE) {
      const chunk = allItems.slice(i, i + MAIL_UPSERT_BATCH_SIZE);
      await db
        .insert(exchangeMailMessages)
        .values(
          chunk.map((item) => ({
            userId,
            folder: item.folder,
            ewsItemId: item.ewsItemId,
            ewsChangeKey: item.ewsChangeKey,
            conversationId: item.conversationId,
            threadKey: computeMailThreadKey(item.conversationId, item.subject),
            internetMessageId: item.internetMessageId,
            inReplyTo: item.inReplyTo,
            subject: item.subject,
            fromName: item.fromName,
            fromEmail: item.fromEmail,
            toRecipients: item.toRecipients,
            ccRecipients: item.ccRecipients,
            bccRecipients: item.bccRecipients,
            bodyPreview: item.bodyPreview,
            bodyText: item.bodyText,
            bodyHtml: item.bodyHtml,
            importance: item.importance,
            isRead: item.isRead,
            hasAttachments: item.hasAttachments,
            attachments: item.attachments,
            receivedAt: new Date(item.receivedAt),
            syncedAt,
          })),
        )
        .onConflictDoUpdate({
          target: [exchangeMailMessages.userId, exchangeMailMessages.ewsItemId],
          set: {
            folder: sql`excluded.folder`,
            ewsChangeKey: sql`excluded.ews_change_key`,
            conversationId: sql`CASE WHEN excluded.conversation_id IS NOT NULL AND excluded.conversation_id <> '' THEN excluded.conversation_id ELSE ${exchangeMailMessages.conversationId} END`,
            threadKey: sql`excluded.thread_key`,
            internetMessageId: sql`CASE WHEN excluded.internet_message_id IS NOT NULL AND excluded.internet_message_id <> '' THEN excluded.internet_message_id ELSE ${exchangeMailMessages.internetMessageId} END`,
            inReplyTo: sql`CASE WHEN excluded.in_reply_to IS NOT NULL AND excluded.in_reply_to <> '' THEN excluded.in_reply_to ELSE ${exchangeMailMessages.inReplyTo} END`,
            subject: sql`excluded.subject`,
            fromName: sql`excluded.from_name`,
            fromEmail: sql`excluded.from_email`,
            toRecipients: sql`excluded.to_recipients`,
            ccRecipients: sql`excluded.cc_recipients`,
            bccRecipients: sql`CASE WHEN jsonb_array_length(excluded.bcc_recipients) > 0 THEN excluded.bcc_recipients ELSE ${exchangeMailMessages.bccRecipients} END`,
            bodyPreview: sql`excluded.body_preview`,
            bodyText: sql`CASE WHEN excluded.body_text IS NOT NULL AND excluded.body_text <> '' THEN excluded.body_text ELSE ${exchangeMailMessages.bodyText} END`,
            bodyHtml: sql`CASE WHEN excluded.body_html IS NOT NULL AND excluded.body_html <> '' THEN excluded.body_html ELSE ${exchangeMailMessages.bodyHtml} END`,
            importance: sql`excluded.importance`,
            isRead: sql`excluded.is_read`,
            hasAttachments: sql`excluded.has_attachments`,
            attachments: sql`CASE WHEN jsonb_array_length(excluded.attachments) > 0 THEN excluded.attachments ELSE ${exchangeMailMessages.attachments} END`,
            receivedAt: sql`excluded.received_at`,
            syncedAt: sql`excluded.synced_at`,
          },
        });
    }

    await db
      .update(exchangeAccounts)
      .set({
        status: "connected",
        lastError: null,
        lastMailSyncAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(exchangeAccounts.id, account.id));

    getSocketServer()?.to(`user:${userId}`).emit("exchange:updated", { scope: "mail" });
    return { inboxCount: inboxItems.length, sentCount: sentItems.length };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db
      .update(exchangeAccounts)
      .set({ status: "error", lastError: msg, updatedAt: new Date() })
      .where(eq(exchangeAccounts.id, account.id));
    throw err;
  }
}

let bgSyncRunning = false;
const MAX_BG_SYNC_CONCURRENCY = 3;
const BG_SYNC_BASE_RETRY_MS = 180_000;
const BG_SYNC_MAX_RETRY_MS = 60 * 60_000;
const bgSyncRetryState = new Map<string, { failures: number; nextRetryAt: number }>();

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        await worker(items[index]!);
      }
    }),
  );
}

export function startExchangeBackgroundSync(): void {
  const timer = setInterval(async () => {
    if (bgSyncRunning) return;
    bgSyncRunning = true;
    try {
      const candidateAccounts = await db
        .select()
        .from(exchangeAccounts)
        .where(inArray(exchangeAccounts.status, ["connected", "error"]));

      const candidateUserIds = new Set(candidateAccounts.map((acc) => acc.userId));
      for (const userId of bgSyncRetryState.keys()) {
        if (!candidateUserIds.has(userId)) {
          bgSyncRetryState.delete(userId);
        }
      }

      const now = Date.now();
      const eligibleAccounts = candidateAccounts.filter((acc) => {
        if (acc.status === "connected") {
          bgSyncRetryState.delete(acc.userId);
          return true;
        }
        const retryInfo = bgSyncRetryState.get(acc.userId);
        if (retryInfo) {
          return now >= retryInfo.nextRetryAt;
        }
        return now - acc.updatedAt.getTime() >= BG_SYNC_BASE_RETRY_MS;
      });

      await runWithConcurrency(eligibleAccounts, MAX_BG_SYNC_CONCURRENCY, async (acc) => {
        let hadError = false;
        if (acc.syncCalendarEnabled) {
          try {
            await syncUserCalendarFromExchange(acc.userId);
          } catch {
            hadError = true;
          }
        }
        if (acc.syncMailEnabled) {
          try {
            await syncUserMailFromExchange(acc.userId);
          } catch {
            hadError = true;
          }
        }

        if (hadError) {
          const prevFailures = bgSyncRetryState.get(acc.userId)?.failures ?? 0;
          const failures = prevFailures + 1;
          const backoffMs = Math.min(
            BG_SYNC_MAX_RETRY_MS,
            BG_SYNC_BASE_RETRY_MS * 2 ** Math.min(failures - 1, 5),
          );
          bgSyncRetryState.set(acc.userId, {
            failures,
            nextRetryAt: Date.now() + backoffMs,
          });
        } else {
          bgSyncRetryState.delete(acc.userId);
        }
      });
    } catch {
      // Игнорируем фоновые ошибки синхронизации
    } finally {
      bgSyncRunning = false;
    }
  }, 180_000);
  timer.unref();
}
