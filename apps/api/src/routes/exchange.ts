import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  computeMailThreadKey,
  connectExchangeSchema,
  createExchangeMailFolderSchema,
  DEFAULT_EXCHANGE_MAIL_SETTINGS,
  exchangeMailFolderSchema,
  exchangeMailSettingsSchema,
  markExchangeMailReadSchema,
  moveExchangeMailSchema,
  sendExchangeMailSchema,
  SYSTEM_MAIL_FOLDERS,
  updateExchangeMailFolderSchema,
  type CalendarFeedInfoDTO,
  type ExchangeContactDTO,
  type ExchangeMailFolder,
  type ExchangeMailFolderDTO,
  type ExchangeMailMessageDTO,
  type ExchangeSystemMailFolder,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  calendarFeedTokens,
  callSessions,
  exchangeAccounts,
  exchangeExternalEvents,
  exchangeMailFolders,
  exchangeMailMessages,
  exchangeMeetingLinks,
  meetingOccurrenceOverrides,
  meetingParticipants,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { getSocketServer } from "../realtime/socket.js";
import { extractBearerToken, verifyAuthToken, type UserTokenPayload } from "../services/auth.js";
import { validateOutboundUrl } from "../services/url-guard.js";
import {
  ewsCreateMailFolder,
  ewsDeleteMailFolder,
  ewsDeleteMailItem,
  ewsFindPersonalContacts,
  ewsGetMailMessage,
  ewsMarkMailRead,
  ewsMoveMailItem,
  ewsRenameMailFolder,
  ewsResolveNames,
  ewsSendMail,
  testEwsConnection,
} from "../services/ews.js";
import {
  accountRowToEwsConfig,
  decryptExchangePassword,
  encryptExchangePassword,
  pushMeetingToExchangeForUser,
  syncUserCalendarFromExchange,
  syncUserMailFromExchange,
  toExchangeAccountDto,
} from "../services/exchange-sync.js";
import { generateCalendarFeedIcs, generateMeetingIcs, type IcsMeetingInput } from "../services/ical.js";
import { requireUser } from "./auth.js";
import { canUserViewMeeting, listVisibleMeetingsForUser } from "./meetings.js";

const uuidSchema = z.string().uuid();

async function requireEmployee(
  request: Parameters<typeof requireUser>[0],
  reply: FastifyReply,
): Promise<UserTokenPayload | null> {
  const auth = await requireUser(request, reply);
  if (!auth) return null;
  if (auth.role === "guest") {
    await reply.code(403).send({ error: "Внешним пользователям интеграция с Exchange недоступна" });
    return null;
  }
  return auth;
}

function buildFeedInfo(token: string): CalendarFeedInfoDTO {
  const base = env.API_PUBLIC_URL.replace(/\/$/, "");
  const httpsUrl = `${base}/api/v1/calendar/feed/${token}.ics`;
  const webcalUrl = httpsUrl.replace(/^https?:\/\//i, "webcal://");
  return {
    token,
    httpsUrl,
    webcalUrl,
    rotatedAt: new Date().toISOString(),
  };
}

const SYSTEM_FOLDER_LABELS: Record<ExchangeSystemMailFolder, string> = {
  inbox: "Входящие",
  sentitems: "Отправленные",
  drafts: "Черновики",
  archive: "Архив",
  junkemail: "Спам",
  deleteditems: "Удалённые",
};

type MailRowForDto = Omit<
  typeof exchangeMailMessages.$inferSelect,
  "userId" | "ewsChangeKey" | "syncedAt" | "bodyText" | "bodyHtml"
> & {
  bodyText?: string | null;
  bodyHtml?: string | null;
};

function toMailDto(row: MailRowForDto): ExchangeMailMessageDTO {
  const threadKey =
    row.threadKey && row.threadKey.trim()
      ? row.threadKey
      : computeMailThreadKey(row.conversationId, row.subject);
  return {
    id: row.id,
    folder: row.folder,
    ewsItemId: row.ewsItemId,
    conversationId: row.conversationId ?? null,
    threadKey,
    internetMessageId: row.internetMessageId ?? null,
    inReplyTo: row.inReplyTo ?? null,
    subject: row.subject,
    fromName: row.fromName,
    fromEmail: row.fromEmail,
    toRecipients: Array.isArray(row.toRecipients) ? row.toRecipients : [],
    ccRecipients: Array.isArray(row.ccRecipients) ? row.ccRecipients : [],
    bccRecipients: Array.isArray(row.bccRecipients) ? row.bccRecipients : [],
    bodyPreview: row.bodyPreview,
    bodyText: row.bodyText ?? null,
    bodyHtml: row.bodyHtml ?? null,
    importance: row.importance ?? "normal",
    isRead: row.isRead,
    hasAttachments: row.hasAttachments,
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    receivedAt: row.receivedAt.toISOString(),
  };
}

async function loadMeetingsForIcs(
  meetingRows: Array<typeof callSessions.$inferSelect>,
): Promise<IcsMeetingInput[]> {
  if (meetingRows.length === 0) return [];
  const ids = meetingRows.map((m) => m.id);
  const [participantRows, overrideRows] = await Promise.all([
    db
      .select({
        callSessionId: meetingParticipants.callSessionId,
        role: meetingParticipants.role,
        rsvpStatus: meetingParticipants.rsvpStatus,
        displayName: users.displayName,
        email: users.email,
      })
      .from(meetingParticipants)
      .innerJoin(users, eq(meetingParticipants.userId, users.id))
      .where(inArray(meetingParticipants.callSessionId, ids)),
    db
      .select()
      .from(meetingOccurrenceOverrides)
      .where(inArray(meetingOccurrenceOverrides.callSessionId, ids)),
  ]);

  const byMeeting = new Map<string, IcsMeetingInput["participants"]>();
  for (const p of participantRows) {
    const list = byMeeting.get(p.callSessionId) ?? [];
    list.push({
      displayName: p.displayName,
      email: p.email,
      role: p.role,
      rsvpStatus: p.rsvpStatus,
    });
    byMeeting.set(p.callSessionId, list);
  }

  const overridesByMeeting = new Map<string, NonNullable<IcsMeetingInput["overrides"]>>();
  for (const ov of overrideRows) {
    const list = overridesByMeeting.get(ov.callSessionId) ?? [];
    list.push({
      id: ov.id,
      callSessionId: ov.callSessionId,
      originalStartAt: ov.originalStartAt.toISOString(),
      occurrenceIndex: ov.occurrenceIndex,
      isCancelled: ov.isCancelled,
      overrideStartAt: ov.overrideStartAt ? ov.overrideStartAt.toISOString() : null,
      overrideDurationMinutes: ov.overrideDurationMinutes ?? null,
      overrideTitle: ov.overrideTitle ?? null,
      overrideDescription: ov.overrideDescription ?? null,
    });
    overridesByMeeting.set(ov.callSessionId, list);
  }

  return meetingRows.map((m) => ({
    id: m.id,
    title: m.title,
    description: m.description ?? null,
    inviteSlug: m.inviteSlug,
    scheduledAt: m.scheduledAt,
    createdAt: m.createdAt,
    durationMinutes: m.durationMinutes,
    recurrence: m.recurrence ?? null,
    overrides: overridesByMeeting.get(m.id) ?? [],
    participants: byMeeting.get(m.id) ?? [],
    externalAttendeeEmails: Array.isArray(m.externalAttendeeEmails)
      ? m.externalAttendeeEmails
      : [],
  }));
}

export async function registerExchangeRoutes(app: FastifyInstance): Promise<void> {
  // -------------------------------------------------------------------------
  // 1. iCalendar (.ics export & personal webcal:// subscription feed)
  // -------------------------------------------------------------------------

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    "/api/v1/meetings/:id/ics",
    async (request, reply) => {
      const rawToken =
        extractBearerToken(request.headers.authorization) ??
        (typeof request.query.token === "string" ? request.query.token : null);
      const auth = rawToken ? await verifyAuthToken(rawToken) : null;
      if (!auth || auth.kind !== "user" || auth.role === "guest") {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const canView = await canUserViewMeeting(auth, meeting, { allowAdminOverride: true });
      if (!canView) {
        return reply.code(403).send({ error: "Нет доступа к этой встрече" });
      }

      const [icsInput] = await loadMeetingsForIcs([meeting]);
      const icsContent = generateMeetingIcs(icsInput!, env.WEB_URL, "PUBLISH");

      reply.header("Content-Type", "text/calendar; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="lsm-meeting-${meeting.inviteSlug}.ics"`);
      reply.header("Cache-Control", "no-store");
      return reply.send(icsContent);
    },
  );

  app.get("/api/v1/calendar/feed-token", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    let [row] = await db
      .select()
      .from(calendarFeedTokens)
      .where(eq(calendarFeedTokens.userId, auth.sub))
      .limit(1);

    if (!row) {
      const token = randomBytes(24).toString("hex");
      [row] = await db
        .insert(calendarFeedTokens)
        .values({ userId: auth.sub, token })
        .returning();
    }

    const info = buildFeedInfo(row!.token);
    info.rotatedAt = row!.rotatedAt.toISOString();
    return reply.send({ feed: info });
  });

  app.post("/api/v1/calendar/feed-token/rotate", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const newToken = randomBytes(24).toString("hex");
    const now = new Date();
    const [existing] = await db
      .select()
      .from(calendarFeedTokens)
      .where(eq(calendarFeedTokens.userId, auth.sub))
      .limit(1);

    if (existing) {
      await db
        .update(calendarFeedTokens)
        .set({ token: newToken, rotatedAt: now })
        .where(eq(calendarFeedTokens.id, existing.id));
    } else {
      await db.insert(calendarFeedTokens).values({
        userId: auth.sub,
        token: newToken,
        rotatedAt: now,
      });
    }

    const info = buildFeedInfo(newToken);
    info.rotatedAt = now.toISOString();
    return reply.send({ feed: info });
  });

  app.get<{ Params: { feedToken: string }; Querystring: { scope?: string } }>(
    "/api/v1/calendar/feed/:feedToken",
    async (request, reply) => {
      const rawParam = request.params.feedToken.replace(/\.ics$/i, "");
      if (!/^[a-f0-9]{32,128}$/i.test(rawParam)) {
        return reply.code(404).send({ error: "Календарная подписка не найдена" });
      }

      const [tokenRow] = await db
        .select({
          userId: calendarFeedTokens.userId,
          displayName: users.displayName,
        })
        .from(calendarFeedTokens)
        .innerJoin(users, eq(calendarFeedTokens.userId, users.id))
        .where(eq(calendarFeedTokens.token, rawParam))
        .limit(1);

      if (!tokenRow) {
        return reply.code(404).send({ error: "Календарная подписка не найдена или отозвана" });
      }

      const visibleMeetings = await listVisibleMeetingsForUser(tokenRow.userId, 300);
      const scheduled = visibleMeetings.filter((m) => m.scheduledAt !== null);

      const icsInputs = await loadMeetingsForIcs(scheduled);
      const ics = generateCalendarFeedIcs(
        icsInputs,
        env.WEB_URL,
        `LSM.Comms — ${tokenRow.displayName}`,
      );

      reply.header("Content-Type", "text/calendar; charset=utf-8");
      reply.header("Content-Disposition", 'inline; filename="lsm-comms-calendar.ics"');
      reply.header("Cache-Control", "no-cache, must-revalidate");
      return reply.send(ics);
    },
  );

  // -------------------------------------------------------------------------
  // 2. Per-User Exchange (EWS) Account Management
  // -------------------------------------------------------------------------

  app.get("/api/v1/exchange/account", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const [account] = await db
      .select()
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.userId, auth.sub))
      .limit(1);

    return reply.send({ account: account ? toExchangeAccountDto(account) : null });
  });

  app.post("/api/v1/exchange/test", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const parsed = connectExchangeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Проверьте корректность полей Exchange", details: parsed.error.flatten() });
    }

    const urlCheck = await validateOutboundUrl(parsed.data.ewsUrl, {
      requireHttps: false,
      allowPrivateNetwork: true,
    });
    if (!urlCheck.ok) {
      return reply.code(400).send({ error: `Недопустимый EWS URL: ${urlCheck.error}` });
    }

    let password = parsed.data.password;
    if (!password) {
      const [existing] = await db
        .select()
        .from(exchangeAccounts)
        .where(eq(exchangeAccounts.userId, auth.sub))
        .limit(1);
      if (!existing) {
        return reply.code(400).send({ error: "Укажите пароль от аккаунта Exchange" });
      }
      if (
        existing.ewsUrl !== parsed.data.ewsUrl ||
        existing.username !== parsed.data.username ||
        existing.authType !== parsed.data.authType
      ) {
        return reply.code(400).send({
          error: "При изменении адреса EWS, логина или типа аутентификации необходимо повторно ввести пароль",
        });
      }
      password = decryptExchangePassword(existing.encryptedPassword);
    }

    try {
      const info = await testEwsConnection({
        ewsUrl: parsed.data.ewsUrl,
        username: parsed.data.username,
        password,
        authType: parsed.data.authType,
        allowSelfSignedTls: parsed.data.allowSelfSignedTls,
      });
      return reply.send(info);
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Не удалось подключиться к Exchange EWS",
      });
    }
  });

  app.put("/api/v1/exchange/account", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const parsed = connectExchangeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Проверьте корректность полей Exchange", details: parsed.error.flatten() });
    }

    const urlCheck = await validateOutboundUrl(parsed.data.ewsUrl, {
      requireHttps: false,
      allowPrivateNetwork: true,
    });
    if (!urlCheck.ok) {
      return reply.code(400).send({ error: `Недопустимый EWS URL: ${urlCheck.error}` });
    }

    const [existing] = await db
      .select()
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.userId, auth.sub))
      .limit(1);

    let password = parsed.data.password;
    if (!password) {
      if (!existing) {
        return reply.code(400).send({ error: "Укажите пароль от аккаунта Exchange" });
      }
      if (
        existing.ewsUrl !== parsed.data.ewsUrl ||
        existing.username !== parsed.data.username ||
        existing.authType !== parsed.data.authType
      ) {
        return reply.code(400).send({
          error: "При изменении адреса EWS, логина или типа аутентификации необходимо повторно ввести пароль",
        });
      }
      password = decryptExchangePassword(existing.encryptedPassword);
    }

    try {
      await testEwsConnection({
        ewsUrl: parsed.data.ewsUrl,
        username: parsed.data.username,
        password,
        authType: parsed.data.authType,
        allowSelfSignedTls: parsed.data.allowSelfSignedTls,
      });
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Не удалось подключиться к Exchange EWS",
      });
    }

    const encryptedPassword = encryptExchangePassword(password);
    const now = new Date();

    let saved: typeof exchangeAccounts.$inferSelect;
    if (existing) {
      const [updated] = await db
        .update(exchangeAccounts)
        .set({
          ewsUrl: parsed.data.ewsUrl,
          email: parsed.data.email.toLowerCase(),
          username: parsed.data.username,
          encryptedPassword,
          authType: parsed.data.authType,
          allowSelfSignedTls: parsed.data.allowSelfSignedTls,
          syncCalendarEnabled: parsed.data.syncCalendarEnabled,
          pushMeetingsEnabled: parsed.data.pushMeetingsEnabled,
          syncMailEnabled: parsed.data.syncMailEnabled,
          status: "connected",
          lastError: null,
          updatedAt: now,
        })
        .where(eq(exchangeAccounts.id, existing.id))
        .returning();
      saved = updated!;
    } else {
      const [inserted] = await db
        .insert(exchangeAccounts)
        .values({
          userId: auth.sub,
          ewsUrl: parsed.data.ewsUrl,
          email: parsed.data.email.toLowerCase(),
          username: parsed.data.username,
          encryptedPassword,
          authType: parsed.data.authType,
          allowSelfSignedTls: parsed.data.allowSelfSignedTls,
          syncCalendarEnabled: parsed.data.syncCalendarEnabled,
          pushMeetingsEnabled: parsed.data.pushMeetingsEnabled,
          syncMailEnabled: parsed.data.syncMailEnabled,
          status: "connected",
          lastError: null,
          updatedAt: now,
        })
        .returning();
      saved = inserted!;
    }

    let calendarSync: { importedCount: number; skippedDuplicates: number } | null = null;
    let mailSync: { inboxCount: number; sentCount: number } | null = null;

    if (saved.syncCalendarEnabled) {
      calendarSync = await syncUserCalendarFromExchange(auth.sub).catch(() => null);
    }
    if (saved.syncMailEnabled) {
      mailSync = await syncUserMailFromExchange(auth.sub).catch(() => null);
    }

    const [fresh] = await db
      .select()
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.id, saved.id))
      .limit(1);

    getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "account" });

    return reply.send({
      account: toExchangeAccountDto(fresh ?? saved),
      calendarSync,
      mailSync,
    });
  });

  app.delete("/api/v1/exchange/account", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    await Promise.all([
      db.delete(exchangeAccounts).where(eq(exchangeAccounts.userId, auth.sub)),
      db.delete(exchangeExternalEvents).where(eq(exchangeExternalEvents.userId, auth.sub)),
      db.delete(exchangeMailMessages).where(eq(exchangeMailMessages.userId, auth.sub)),
      db.delete(exchangeMailFolders).where(eq(exchangeMailFolders.userId, auth.sub)),
      db.delete(exchangeMeetingLinks).where(eq(exchangeMeetingLinks.userId, auth.sub)),
    ]);

    getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "account" });
    return reply.send({ ok: true });
  });

  // -------------------------------------------------------------------------
  // 3. Manual Sync & Push Meeting to Exchange
  // -------------------------------------------------------------------------

  app.post("/api/v1/exchange/sync-calendar", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    try {
      const result = await syncUserCalendarFromExchange(auth.sub);
      return reply.send({ ok: true, ...result });
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Ошибка синхронизации календаря Exchange",
      });
    }
  });

  app.post("/api/v1/exchange/sync-mail", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    try {
      const result = await syncUserMailFromExchange(auth.sub);
      return reply.send({ ok: true, ...result });
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Ошибка синхронизации почты Exchange",
      });
    }
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/sync-exchange",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const canView = await canUserViewMeeting(auth, meeting, { allowAdminOverride: false });
      if (!canView) {
        return reply.code(403).send({ error: "Нет доступа к этой встрече" });
      }

      const result = await pushMeetingToExchangeForUser(auth.sub, request.params.id, {
        force: true,
      });
      if (!result.synced) {
        return reply.code(400).send({
          error:
            result.error ||
            "Аккаунт Exchange не подключён. Подключите его в настройках Outlook / Exchange.",
        });
      }
      return reply.send({ ok: true, ewsItemId: result.ewsItemId });
    },
  );

  // -------------------------------------------------------------------------
  // 4. Exchange Mail Settings & Folders API
  // -------------------------------------------------------------------------

  app.patch("/api/v1/exchange/mail/settings", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const parsed = exchangeMailSettingsSchema.partial().safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Некорректные настройки почты", details: parsed.error.flatten() });
    }

    const [account] = await db
      .select()
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.userId, auth.sub))
      .limit(1);

    if (!account) {
      return reply.code(404).send({ error: "Аккаунт Exchange не подключён" });
    }

    const nextSettings = exchangeMailSettingsSchema.parse({
      ...DEFAULT_EXCHANGE_MAIL_SETTINGS,
      ...(account.mailSettings ?? {}),
      ...parsed.data,
    });

    const [updated] = await db
      .update(exchangeAccounts)
      .set({ mailSettings: nextSettings, updatedAt: new Date() })
      .where(eq(exchangeAccounts.id, account.id))
      .returning();

    return reply.send({
      mailSettings: nextSettings,
      account: toExchangeAccountDto(updated!),
    });
  });

  app.get("/api/v1/exchange/mail/folders", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const [customFolders, folderCounts] = await Promise.all([
      db
        .select()
        .from(exchangeMailFolders)
        .where(and(eq(exchangeMailFolders.userId, auth.sub), eq(exchangeMailFolders.kind, "custom")))
        .orderBy(asc(exchangeMailFolders.name)),
      db
        .select({
          folder: exchangeMailMessages.folder,
          total: sql<number>`count(*)::int`,
          unread: sql<number>`count(*) filter (where ${exchangeMailMessages.isRead} = false)::int`,
        })
        .from(exchangeMailMessages)
        .where(eq(exchangeMailMessages.userId, auth.sub))
        .groupBy(exchangeMailMessages.folder),
    ]);

    const counts = new Map<string, { total: number; unread: number }>(
      folderCounts.map((row) => [
        row.folder,
        { total: Number(row.total ?? 0), unread: Number(row.unread ?? 0) },
      ]),
    );

    const folders: ExchangeMailFolderDTO[] = [
      ...SYSTEM_MAIL_FOLDERS.map((sysKey) => {
        const c = counts.get(sysKey) ?? { total: 0, unread: 0 };
        return {
          id: sysKey,
          ewsFolderId: null,
          name: SYSTEM_FOLDER_LABELS[sysKey],
          kind: "system" as const,
          systemType: sysKey,
          unreadCount: c.unread,
          totalCount: c.total,
        };
      }),
      ...customFolders.map((cf) => {
        const c = counts.get(cf.folderKey) ?? { total: 0, unread: 0 };
        return {
          id: cf.folderKey,
          ewsFolderId: cf.ewsFolderId ?? null,
          name: cf.name,
          kind: "custom" as const,
          systemType: null,
          unreadCount: c.unread,
          totalCount: c.total,
        };
      }),
    ];

    return reply.send({ folders });
  });

  app.post("/api/v1/exchange/mail/folders", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const parsed = createExchangeMailFolderSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Укажите корректное название папки" });
    }

    const [account] = await db
      .select()
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.userId, auth.sub))
      .limit(1);

    let ewsFolderId: string | null = null;
    let ewsChangeKey: string | null = null;
    if (account && account.status !== "disconnected") {
      try {
        const created = await ewsCreateMailFolder(accountRowToEwsConfig(account), parsed.data.name);
        ewsFolderId = created.ewsFolderId;
        ewsChangeKey = created.ewsChangeKey;
      } catch {
        // Fallback: keep folder locally if EWS server rejects CreateFolder
      }
    }

    const folderKey = ewsFolderId
      ? `ews:${ewsFolderId.slice(0, 120)}`
      : `custom:${randomBytes(8).toString("hex")}`;

    const [inserted] = await db
      .insert(exchangeMailFolders)
      .values({
        userId: auth.sub,
        folderKey,
        ewsFolderId,
        ewsChangeKey,
        name: parsed.data.name,
        kind: "custom",
        systemType: null,
      })
      .returning();

    getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "mail" });

    return reply.code(201).send({
      folder: {
        id: inserted!.folderKey,
        ewsFolderId: inserted!.ewsFolderId ?? null,
        name: inserted!.name,
        kind: "custom" as const,
        systemType: null,
        unreadCount: 0,
        totalCount: 0,
      } satisfies ExchangeMailFolderDTO,
    });
  });

  app.patch<{ Params: { folderKey: string } }>(
    "/api/v1/exchange/mail/folders/:folderKey",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;

      const parsed = updateExchangeMailFolderSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Укажите корректное название папки" });
      }

      const folderKey = request.params.folderKey;
      const [existing] = await db
        .select()
        .from(exchangeMailFolders)
        .where(
          and(
            eq(exchangeMailFolders.userId, auth.sub),
            eq(exchangeMailFolders.folderKey, folderKey),
            eq(exchangeMailFolders.kind, "custom"),
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "Папка не найдена или является системной" });
      }

      let nextChangeKey = existing.ewsChangeKey;
      if (existing.ewsFolderId) {
        const [account] = await db
          .select()
          .from(exchangeAccounts)
          .where(eq(exchangeAccounts.userId, auth.sub))
          .limit(1);
        if (account && account.status !== "disconnected") {
          try {
            const res = await ewsRenameMailFolder(
              accountRowToEwsConfig(account),
              existing.ewsFolderId,
              existing.ewsChangeKey,
              parsed.data.name,
            );
            nextChangeKey = res.ewsChangeKey;
          } catch {
            // Keep local rename
          }
        }
      }

      const [updated] = await db
        .update(exchangeMailFolders)
        .set({ name: parsed.data.name, ewsChangeKey: nextChangeKey, updatedAt: new Date() })
        .where(eq(exchangeMailFolders.id, existing.id))
        .returning();

      getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "mail" });

      return reply.send({
        folder: {
          id: updated!.folderKey,
          ewsFolderId: updated!.ewsFolderId ?? null,
          name: updated!.name,
          kind: "custom" as const,
          systemType: null,
          unreadCount: 0,
          totalCount: 0,
        } satisfies ExchangeMailFolderDTO,
      });
    },
  );

  app.delete<{ Params: { folderKey: string } }>(
    "/api/v1/exchange/mail/folders/:folderKey",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;

      const folderKey = request.params.folderKey;
      const [existing] = await db
        .select()
        .from(exchangeMailFolders)
        .where(
          and(
            eq(exchangeMailFolders.userId, auth.sub),
            eq(exchangeMailFolders.folderKey, folderKey),
            eq(exchangeMailFolders.kind, "custom"),
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "Папка не найдена или является системной" });
      }

      if (existing.ewsFolderId) {
        const [account] = await db
          .select()
          .from(exchangeAccounts)
          .where(eq(exchangeAccounts.userId, auth.sub))
          .limit(1);
        if (account && account.status !== "disconnected") {
          try {
            await ewsDeleteMailFolder(accountRowToEwsConfig(account), existing.ewsFolderId);
          } catch {
            // Keep local delete
          }
        }
      }

      await db
        .update(exchangeMailMessages)
        .set({ folder: "deleteditems" })
        .where(
          and(
            eq(exchangeMailMessages.userId, auth.sub),
            eq(exchangeMailMessages.folder, existing.folderKey),
          ),
        );
      await db.delete(exchangeMailFolders).where(eq(exchangeMailFolders.id, existing.id));

      getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "mail" });
      return reply.send({ ok: true });
    },
  );

  // -------------------------------------------------------------------------
  // 5. Exchange Mail Client API (List / Thread / Read / Mark Read / Move / Delete / Send)
  // -------------------------------------------------------------------------

  app.get<{ Querystring: { folder?: string; q?: string } }>(
    "/api/v1/exchange/mail",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;

      let folder: ExchangeMailFolder = "inbox";
      if (request.query.folder) {
        const parsedFolder = exchangeMailFolderSchema.safeParse(request.query.folder);
        if (!parsedFolder.success) {
          return reply.code(400).send({ error: "Некорректная папка почты" });
        }
        folder = parsedFolder.data;
      }

      const conditions = [eq(exchangeMailMessages.userId, auth.sub)];
      if (folder !== "all") {
        conditions.push(eq(exchangeMailMessages.folder, folder));
      }
      const q = request.query.q?.trim();
      if (q) {
        const escaped = q.replace(/[\\%_]/g, "\\$&");
        const pattern = `%${escaped}%`;
        conditions.push(
          or(
            ilike(exchangeMailMessages.subject, pattern),
            ilike(exchangeMailMessages.fromName, pattern),
            ilike(exchangeMailMessages.fromEmail, pattern),
            ilike(exchangeMailMessages.bodyPreview, pattern),
          )!,
        );
      }

      const [rows, [inboxUnreadRow]] = await Promise.all([
        db
          .select({
            id: exchangeMailMessages.id,
            folder: exchangeMailMessages.folder,
            ewsItemId: exchangeMailMessages.ewsItemId,
            conversationId: exchangeMailMessages.conversationId,
            threadKey: exchangeMailMessages.threadKey,
            internetMessageId: exchangeMailMessages.internetMessageId,
            inReplyTo: exchangeMailMessages.inReplyTo,
            subject: exchangeMailMessages.subject,
            fromName: exchangeMailMessages.fromName,
            fromEmail: exchangeMailMessages.fromEmail,
            toRecipients: exchangeMailMessages.toRecipients,
            ccRecipients: exchangeMailMessages.ccRecipients,
            bccRecipients: exchangeMailMessages.bccRecipients,
            bodyPreview: exchangeMailMessages.bodyPreview,
            importance: exchangeMailMessages.importance,
            isRead: exchangeMailMessages.isRead,
            hasAttachments: exchangeMailMessages.hasAttachments,
            attachments: exchangeMailMessages.attachments,
            receivedAt: exchangeMailMessages.receivedAt,
          })
          .from(exchangeMailMessages)
          .where(and(...conditions))
          .orderBy(desc(exchangeMailMessages.receivedAt))
          .limit(200),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(exchangeMailMessages)
          .where(
            and(
              eq(exchangeMailMessages.userId, auth.sub),
              eq(exchangeMailMessages.folder, "inbox"),
              eq(exchangeMailMessages.isRead, false),
            ),
          ),
      ]);

      return reply.send({
        folder,
        unreadInboxCount: Number(inboxUnreadRow?.count ?? 0),
        messages: rows.map(toMailDto),
      });
    },
  );

  app.get<{ Querystring: { threadKey?: string; conversationId?: string } }>(
    "/api/v1/exchange/mail/thread",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;

      const threadKey = request.query.threadKey?.trim();
      const conversationId = request.query.conversationId?.trim();
      if (!threadKey && !conversationId) {
        return reply.code(400).send({ error: "Укажите threadKey или conversationId" });
      }

      const matchCond =
        threadKey && conversationId
          ? or(
              eq(exchangeMailMessages.threadKey, threadKey),
              eq(exchangeMailMessages.conversationId, conversationId),
            )!
          : threadKey
            ? eq(exchangeMailMessages.threadKey, threadKey)
            : eq(exchangeMailMessages.conversationId, conversationId!);

      const rows = await db
        .select()
        .from(exchangeMailMessages)
        .where(and(eq(exchangeMailMessages.userId, auth.sub), matchCond))
        .orderBy(asc(exchangeMailMessages.receivedAt))
        .limit(100);

      return reply.send({
        threadKey: threadKey || (rows[0] ? toMailDto(rows[0]).threadKey : ""),
        messages: rows.map(toMailDto),
      });
    },
  );

  app.get<{ Params: { id: string } }>("/api/v1/exchange/mail/:id", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Письмо не найдено" });
    }

    const [row] = await db
      .select()
      .from(exchangeMailMessages)
      .where(and(eq(exchangeMailMessages.id, request.params.id), eq(exchangeMailMessages.userId, auth.sub)))
      .limit(1);

    if (!row) {
      return reply.code(404).send({ error: "Письмо не найдено" });
    }

    // Lazy-fetch full body & attachments from EWS if not yet cached
    if (!row.bodyText && !row.bodyHtml) {
      const [account] = await db
        .select()
        .from(exchangeAccounts)
        .where(eq(exchangeAccounts.userId, auth.sub))
        .limit(1);

      if (account && account.status !== "disconnected") {
        try {
          const full = await ewsGetMailMessage(
            accountRowToEwsConfig(account),
            row.ewsItemId,
            row.folder,
          );
          if (full) {
            const threadKey = computeMailThreadKey(
              full.conversationId ?? row.conversationId,
              full.subject || row.subject,
            );
            const [updated] = await db
              .update(exchangeMailMessages)
              .set({
                ewsChangeKey: full.ewsChangeKey,
                conversationId: full.conversationId ?? row.conversationId,
                threadKey,
                internetMessageId: full.internetMessageId ?? row.internetMessageId,
                inReplyTo: full.inReplyTo ?? row.inReplyTo,
                bodyPreview: full.bodyPreview ?? row.bodyPreview,
                bodyText: full.bodyText,
                bodyHtml: full.bodyHtml,
                toRecipients: full.toRecipients,
                ccRecipients: full.ccRecipients,
                bccRecipients: full.bccRecipients,
                importance: full.importance,
                hasAttachments: full.hasAttachments,
                attachments: full.attachments,
              })
              .where(eq(exchangeMailMessages.id, row.id))
              .returning();
            if (updated) {
              return reply.send({ message: toMailDto(updated) });
            }
          }
        } catch {
          // Возвращаем кэшированный фрагмент, если Exchange временно недоступен
        }
      }
    }

    return reply.send({ message: toMailDto(row) });
  });

  app.patch<{ Params: { id: string } }>(
    "/api/v1/exchange/mail/:id/read",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Письмо не найдено" });
      }

      const parsed = markExchangeMailReadSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error" });
      }

      const [row] = await db
        .select()
        .from(exchangeMailMessages)
        .where(and(eq(exchangeMailMessages.id, request.params.id), eq(exchangeMailMessages.userId, auth.sub)))
        .limit(1);

      if (!row) {
        return reply.code(404).send({ error: "Письмо не найдено" });
      }

      let nextChangeKey = row.ewsChangeKey;
      const [account] = await db
        .select()
        .from(exchangeAccounts)
        .where(eq(exchangeAccounts.userId, auth.sub))
        .limit(1);

      if (account && account.status !== "disconnected") {
        try {
          const res = await ewsMarkMailRead(
            accountRowToEwsConfig(account),
            row.ewsItemId,
            row.ewsChangeKey,
            parsed.data.isRead,
          );
          nextChangeKey = res.changeKey;
        } catch {
          // Обновляем локально даже при временной ошибке сети
        }
      }

      const [updated] = await db
        .update(exchangeMailMessages)
        .set({ isRead: parsed.data.isRead, ewsChangeKey: nextChangeKey })
        .where(eq(exchangeMailMessages.id, row.id))
        .returning();

      return reply.send({ message: toMailDto(updated!) });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/exchange/mail/:id/move",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Письмо не найдено" });
      }

      const parsed = moveExchangeMailSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Укажите целевую папку" });
      }

      const [row] = await db
        .select()
        .from(exchangeMailMessages)
        .where(and(eq(exchangeMailMessages.id, request.params.id), eq(exchangeMailMessages.userId, auth.sub)))
        .limit(1);

      if (!row) {
        return reply.code(404).send({ error: "Письмо не найдено" });
      }

      const targetFolder = parsed.data.targetFolder;
      let targetEwsFolderId: string | null = null;
      if (!SYSTEM_MAIL_FOLDERS.includes(targetFolder as ExchangeSystemMailFolder)) {
        const [customFolder] = await db
          .select()
          .from(exchangeMailFolders)
          .where(
            and(
              eq(exchangeMailFolders.userId, auth.sub),
              eq(exchangeMailFolders.folderKey, targetFolder),
            ),
          )
          .limit(1);
        if (!customFolder) {
          return reply.code(404).send({ error: "Целевая папка не найдена" });
        }
        targetEwsFolderId = customFolder.ewsFolderId;
      }

      let nextItemId = row.ewsItemId;
      let nextChangeKey = row.ewsChangeKey;
      const [account] = await db
        .select()
        .from(exchangeAccounts)
        .where(eq(exchangeAccounts.userId, auth.sub))
        .limit(1);

      if (account && account.status !== "disconnected") {
        try {
          const moved = await ewsMoveMailItem(
            accountRowToEwsConfig(account),
            row.ewsItemId,
            row.ewsChangeKey,
            targetFolder,
            targetEwsFolderId,
          );
          nextItemId = moved.itemId;
          nextChangeKey = moved.changeKey;
        } catch {
          // Обновляем папку локально
        }
      }

      const [updated] = await db
        .update(exchangeMailMessages)
        .set({
          folder: targetFolder,
          ewsItemId: nextItemId,
          ewsChangeKey: nextChangeKey,
        })
        .where(eq(exchangeMailMessages.id, row.id))
        .returning();

      getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "mail" });
      return reply.send({ message: toMailDto(updated!) });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/v1/exchange/mail/:id",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Письмо не найдено" });
      }

      const [row] = await db
        .select()
        .from(exchangeMailMessages)
        .where(and(eq(exchangeMailMessages.id, request.params.id), eq(exchangeMailMessages.userId, auth.sub)))
        .limit(1);

      if (!row) {
        return reply.code(404).send({ error: "Письмо не найдено" });
      }

      const hardDelete = row.folder === "deleteditems";
      const [account] = await db
        .select()
        .from(exchangeAccounts)
        .where(eq(exchangeAccounts.userId, auth.sub))
        .limit(1);

      if (account && account.status !== "disconnected") {
        try {
          await ewsDeleteMailItem(
            accountRowToEwsConfig(account),
            row.ewsItemId,
            row.ewsChangeKey,
            hardDelete,
          );
        } catch {
          // Продолжаем локальное удаление
        }
      }

      if (hardDelete) {
        await db.delete(exchangeMailMessages).where(eq(exchangeMailMessages.id, row.id));
      } else {
        await db
          .update(exchangeMailMessages)
          .set({ folder: "deleteditems" })
          .where(eq(exchangeMailMessages.id, row.id));
      }

      getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "mail" });
      return reply.send({ ok: true, hardDeleted: hardDelete });
    },
  );

  app.post("/api/v1/exchange/mail/send", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const parsed = sendExchangeMailSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Проверьте адреса получателей, тему и текст письма",
        details: parsed.error.flatten(),
      });
    }

    const [account] = await db
      .select()
      .from(exchangeAccounts)
      .where(eq(exchangeAccounts.userId, auth.sub))
      .limit(1);

    if (!account || account.status === "disconnected") {
      return reply
        .code(400)
        .send({ error: "Подключите аккаунт Exchange, чтобы отправлять письма" });
    }

    let parentConversationId: string | null = null;
    let parentInReplyTo: string | null = null;
    let inheritedThreadKey: string | null = null;

    if (parsed.data.replyToMessageId) {
      const [parentMsg] = await db
        .select()
        .from(exchangeMailMessages)
        .where(
          and(
            eq(exchangeMailMessages.id, parsed.data.replyToMessageId),
            eq(exchangeMailMessages.userId, auth.sub),
          ),
        )
        .limit(1);
      if (parentMsg) {
        parentConversationId = parentMsg.conversationId;
        parentInReplyTo = parentMsg.internetMessageId;
        inheritedThreadKey =
          parentMsg.threadKey || computeMailThreadKey(parentMsg.conversationId, parentMsg.subject);
      }
    }

    try {
      const sent = await ewsSendMail(accountRowToEwsConfig(account), {
        to: parsed.data.to,
        cc: parsed.data.cc,
        bcc: parsed.data.bcc,
        subject: parsed.data.subject,
        body: parsed.data.body,
        isHtml: parsed.data.isHtml,
        importance: parsed.data.importance,
        inReplyTo: parentInReplyTo,
        saveAsDraft: parsed.data.saveAsDraft,
      });
      const localItemId = sent.itemId || `local-sent-${randomBytes(8).toString("hex")}`;
      const now = new Date();
      const plainText = parsed.data.isHtml
        ? parsed.data.body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
        : parsed.data.body;
      const targetFolder = parsed.data.saveAsDraft ? "drafts" : "sentitems";
      const threadKey =
        inheritedThreadKey || computeMailThreadKey(parentConversationId, parsed.data.subject);

      const [inserted] = await db
        .insert(exchangeMailMessages)
        .values({
          userId: auth.sub,
          folder: targetFolder,
          ewsItemId: localItemId,
          conversationId: parentConversationId,
          threadKey,
          inReplyTo: parentInReplyTo,
          subject: parsed.data.subject,
          fromName: auth.displayName,
          fromEmail: account.email,
          toRecipients: parsed.data.to.map((email) => ({ name: email, email })),
          ccRecipients: parsed.data.cc.map((email) => ({ name: email, email })),
          bccRecipients: parsed.data.bcc.map((email) => ({ name: email, email })),
          bodyPreview: plainText.slice(0, 240),
          bodyText: plainText,
          bodyHtml: parsed.data.isHtml ? parsed.data.body : null,
          importance: parsed.data.importance,
          isRead: true,
          hasAttachments: false,
          attachments: [],
          receivedAt: now,
          syncedAt: now,
        })
        .onConflictDoNothing()
        .returning();

      getSocketServer()?.to(`user:${auth.sub}`).emit("exchange:updated", { scope: "mail" });

      return reply.code(201).send({
        ok: true,
        message: inserted ? toMailDto(inserted) : null,
      });
    } catch (err) {
      return reply.code(502).send({
        error: err instanceof Error ? err.message : "Не удалось отправить письмо через Exchange",
      });
    }
  });

  // -------------------------------------------------------------------------
  // 5. Exchange Address Book / Global Address List (GAL) & Personal Contacts
  // -------------------------------------------------------------------------

  const PERSONAL_CONTACTS_CACHE_TTL_MS = 60_000;
  const PERSONAL_CONTACTS_CACHE_MAX = 500;
  const personalContactsCache = new Map<
    string,
    { expiresAt: number; contacts: ExchangeContactDTO[] }
  >();

  const prunePersonalContactsCache = (now = Date.now()) => {
    for (const [key, entry] of personalContactsCache) {
      if (entry.expiresAt <= now) {
        personalContactsCache.delete(key);
      }
    }
    while (personalContactsCache.size > PERSONAL_CONTACTS_CACHE_MAX) {
      const oldestKey = personalContactsCache.keys().next().value;
      if (!oldestKey) break;
      personalContactsCache.delete(oldestKey);
    }
  };

  const contactsCleanupTimer = setInterval(() => {
    prunePersonalContactsCache();
  }, 60_000);
  contactsCleanupTimer.unref?.();

  app.get<{ Querystring: { q?: string; limit?: string } }>(
    "/api/v1/exchange/contacts",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;

      const query = (request.query.q ?? "").trim();
      const limit = Math.max(5, Math.min(50, Number(request.query.limit) || 25));

      const [account] = await db
        .select()
        .from(exchangeAccounts)
        .where(eq(exchangeAccounts.userId, auth.sub))
        .limit(1);

      if (!account || account.status === "disconnected") {
        return reply.send({
          exchangeConnected: false,
          contacts: [] as ExchangeContactDTO[],
          warning: null,
        });
      }

      const config = accountRowToEwsConfig(account);
      let warning: string | null = null;

      // 1. Personal Outlook Contacts (cached 60s per user)
      let personalContacts: ExchangeContactDTO[] = [];
      const now = Date.now();
      const cached = personalContactsCache.get(auth.sub);
      if (cached && cached.expiresAt > now) {
        personalContacts = cached.contacts;
      } else {
        if (cached) {
          personalContactsCache.delete(auth.sub);
        }
        try {
          personalContacts = await ewsFindPersonalContacts(config, 100);
          personalContactsCache.delete(auth.sub);
          personalContactsCache.set(auth.sub, {
            expiresAt: now + PERSONAL_CONTACTS_CACHE_TTL_MS,
            contacts: personalContacts,
          });
          prunePersonalContactsCache(now);
        } catch (err) {
          warning =
            err instanceof Error
              ? err.message
              : "Не удалось загрузить личные контакты Exchange";
        }
      }

      // 2. Active Directory GAL + Contacts resolution via EWS ResolveNames when query >= 2 chars
      let galContacts: ExchangeContactDTO[] = [];
      if (query.length >= 2) {
        try {
          galContacts = await ewsResolveNames(config, query, limit);
          warning = null;
        } catch (err) {
          warning =
            err instanceof Error
              ? err.message
              : "Не удалось выполнить поиск в адресной книге Exchange (GAL)";
        }
      }

      // 3. Supplement with recent Exchange mail/calendar contacts cached in DB
      const [recentMailRows, recentCalRows] = await Promise.all([
        db
          .select({
            fromName: exchangeMailMessages.fromName,
            fromEmail: exchangeMailMessages.fromEmail,
            toRecipients: exchangeMailMessages.toRecipients,
            ccRecipients: exchangeMailMessages.ccRecipients,
          })
          .from(exchangeMailMessages)
          .where(eq(exchangeMailMessages.userId, auth.sub))
          .orderBy(desc(exchangeMailMessages.receivedAt))
          .limit(60),
        db
          .select({
            organizerName: exchangeExternalEvents.organizerName,
            organizerEmail: exchangeExternalEvents.organizerEmail,
            attendees: exchangeExternalEvents.attendees,
          })
          .from(exchangeExternalEvents)
          .where(eq(exchangeExternalEvents.userId, auth.sub))
          .limit(60),
      ]);

      const recentMap = new Map<string, ExchangeContactDTO>();
      const addRecent = (emailRaw: string | null | undefined, nameRaw: string | null | undefined) => {
        const email = emailRaw?.trim().toLowerCase();
        if (!email || !email.includes("@") || email === account.email.toLowerCase()) return;
        if (recentMap.has(email)) return;
        recentMap.set(email, {
          email,
          displayName: nameRaw?.trim() || email,
          jobTitle: null,
          department: null,
          company: null,
          mailboxType: "Mailbox",
          source: "exchange_recent",
        });
      };

      for (const m of recentMailRows) {
        addRecent(m.fromEmail, m.fromName);
        if (Array.isArray(m.toRecipients)) {
          for (const r of m.toRecipients) addRecent(r.email, r.name);
        }
        if (Array.isArray(m.ccRecipients)) {
          for (const r of m.ccRecipients) addRecent(r.email, r.name);
        }
      }
      for (const c of recentCalRows) {
        addRecent(c.organizerEmail, c.organizerName);
        if (Array.isArray(c.attendees)) {
          for (const a of c.attendees) addRecent(a.email, a.name);
        }
      }

      // Merge in priority order: GAL ResolveNames -> Personal Contacts -> Recent Exchange
      const merged = new Map<string, ExchangeContactDTO>();
      for (const item of galContacts) {
        merged.set(item.email.toLowerCase(), item);
      }

      const qLower = query.toLowerCase();
      const matchesQuery = (c: ExchangeContactDTO) => {
        if (!qLower) return true;
        return (
          c.displayName.toLowerCase().includes(qLower) ||
          c.email.toLowerCase().includes(qLower) ||
          (c.department?.toLowerCase().includes(qLower) ?? false) ||
          (c.jobTitle?.toLowerCase().includes(qLower) ?? false) ||
          (c.company?.toLowerCase().includes(qLower) ?? false)
        );
      };

      for (const item of personalContacts) {
        const key = item.email.toLowerCase();
        if (!merged.has(key) && matchesQuery(item)) {
          merged.set(key, item);
        }
      }
      for (const item of recentMap.values()) {
        const key = item.email.toLowerCase();
        if (!merged.has(key) && matchesQuery(item)) {
          merged.set(key, item);
        }
      }

      return reply.send({
        exchangeConnected: true,
        contacts: Array.from(merged.values()).slice(0, limit),
        warning,
      });
    },
  );
}
