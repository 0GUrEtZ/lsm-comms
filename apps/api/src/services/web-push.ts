import * as webpush from "web-push";
import { eq, inArray } from "drizzle-orm";
import type { PushNotificationPayloadDTO } from "@lsm/shared";
import { db } from "../db/index.js";
import { pushSubscriptions, pushVapidKeys } from "../db/schema.js";
import { env } from "../env.js";
import { validateOutboundUrl } from "./url-guard.js";

interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

let cachedVapid: VapidConfig | null = null;
let vapidInitPromise: Promise<VapidConfig | null> | null = null;

// Активные таймеры повторного push-пинга входящего звонка (callId -> timer + active recipients)
const callPushPulseTimers = new Map<
  string,
  { timer: NodeJS.Timeout; recipients: Set<string> }
>();

async function ensureVapidConfigured(): Promise<VapidConfig | null> {
  if (cachedVapid) return cachedVapid;
  if (vapidInitPromise) return vapidInitPromise;

  vapidInitPromise = (async () => {
    try {
      if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
        const cfg: VapidConfig = {
          publicKey: env.VAPID_PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY,
          subject: env.VAPID_SUBJECT,
        };
        webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
        cachedVapid = cfg;
        return cfg;
      }

      const [existing] = await db
        .select()
        .from(pushVapidKeys)
        .where(eq(pushVapidKeys.id, "default"))
        .limit(1);

      if (existing) {
        const cfg: VapidConfig = {
          publicKey: existing.publicKey,
          privateKey: existing.privateKey,
          subject: existing.subject || env.VAPID_SUBJECT,
        };
        webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
        cachedVapid = cfg;
        return cfg;
      }

      const generated = webpush.generateVAPIDKeys();
      const subject = env.VAPID_SUBJECT;
      await db
        .insert(pushVapidKeys)
        .values({
          id: "default",
          publicKey: generated.publicKey,
          privateKey: generated.privateKey,
          subject,
        })
        .onConflictDoNothing();

      // Перечитываем на случай конкурентного старта нескольких инстансов
      const [stored] = await db
        .select()
        .from(pushVapidKeys)
        .where(eq(pushVapidKeys.id, "default"))
        .limit(1);

      const finalCfg: VapidConfig = stored
        ? {
            publicKey: stored.publicKey,
            privateKey: stored.privateKey,
            subject: stored.subject || subject,
          }
        : {
            publicKey: generated.publicKey,
            privateKey: generated.privateKey,
            subject,
          };

      webpush.setVapidDetails(finalCfg.subject, finalCfg.publicKey, finalCfg.privateKey);
      cachedVapid = finalCfg;
      return finalCfg;
    } catch (err) {
      console.warn("[web-push] Failed to initialize VAPID config:", err);
      return null;
    } finally {
      vapidInitPromise = null;
    }
  })();

  return vapidInitPromise;
}

export async function getVapidPublicConfig(): Promise<{
  enabled: boolean;
  publicKey: string | null;
}> {
  const cfg = await ensureVapidConfigured();
  if (!cfg) {
    return { enabled: false, publicKey: null };
  }
  return { enabled: true, publicKey: cfg.publicKey };
}

export interface SendPushResult {
  attempted: number;
  delivered: number;
  failed: number;
  removed: number;
}

function applyPrivacyMask(
  payload: PushNotificationPayloadDTO,
  hideContent: boolean,
): PushNotificationPayloadDTO {
  if (!hideContent) return payload;
  if (payload.type === "call_ended" || payload.type === "test") return payload;

  switch (payload.type) {
    case "incoming_call": {
      const { callerName: _callerName, ...rest } = payload;
      return {
        ...rest,
        title: "Входящий звонок",
        body: "Откройте LSM.Comms, чтобы ответить",
      };
    }
    case "call_missed": {
      const { callerName: _callerName, ...rest } = payload;
      return {
        ...rest,
        title: "Пропущенный звонок",
        body: "У вас есть пропущенный звонок в LSM.Comms",
      };
    }
    case "mail":
      return {
        ...payload,
        title: "Новая почта",
        body: "Новое письмо в LSM.Comms",
      };
    case "message":
    default:
      return {
        ...payload,
        title: "LSM.Comms",
        body: "Новое сообщение",
      };
  }
}

export async function sendPushToUsers(
  userIds: string[],
  payload: PushNotificationPayloadDTO,
  options: {
    category: "messages" | "calls" | "mail" | "test";
    ttl?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
  },
): Promise<SendPushResult> {
  const uniqueUserIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueUserIds.length === 0) {
    return { attempted: 0, delivered: 0, failed: 0, removed: 0 };
  }

  const cfg = await ensureVapidConfigured();
  if (!cfg) {
    return { attempted: 0, delivered: 0, failed: 0, removed: 0 };
  }

  const subs = await db
    .select()
    .from(pushSubscriptions)
    .where(inArray(pushSubscriptions.userId, uniqueUserIds));

  const eligibleSubs = subs.filter((sub) => {
    if (options.category === "messages") return sub.notifyMessages;
    if (options.category === "calls") return sub.notifyCalls;
    if (options.category === "mail") return sub.notifyMail;
    return true;
  });

  if (eligibleSubs.length === 0) {
    return { attempted: 0, delivered: 0, failed: 0, removed: 0 };
  }

  let delivered = 0;
  let failed = 0;
  let removed = 0;

  await Promise.all(
    eligibleSubs.map(async (sub) => {
      const endpointCheck = await validateOutboundUrl(sub.endpoint, {
        requireHttps: true,
        allowPrivateNetwork: false,
      });
      if (!endpointCheck.ok) {
        failed += 1;
        return;
      }
      const effectivePayload = applyPrivacyMask(payload, sub.privacyHideContent);
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          JSON.stringify(effectivePayload),
          {
            TTL: options.ttl ?? (options.category === "calls" ? 45 : 3600),
            urgency: options.urgency ?? (options.category === "calls" ? "high" : "normal"),
          },
        );
        delivered += 1;
        await db
          .update(pushSubscriptions)
          .set({ lastSuccessAt: new Date(), updatedAt: new Date() })
          .where(eq(pushSubscriptions.id, sub.id));
      } catch (err) {
        const statusCode =
          typeof err === "object" && err !== null && "statusCode" in err
            ? Number((err as { statusCode?: unknown }).statusCode)
            : 0;

        if (statusCode === 404 || statusCode === 410) {
          removed += 1;
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
        } else {
          failed += 1;
          await db
            .update(pushSubscriptions)
            .set({ lastErrorAt: new Date(), updatedAt: new Date() })
            .where(eq(pushSubscriptions.id, sub.id));
        }
      }
    }),
  );

  return {
    attempted: eligibleSubs.length,
    delivered,
    failed,
    removed,
  };
}

export function stopIncomingCallPushPulse(pulseKey: string): void {
  const entry = callPushPulseTimers.get(pulseKey);
  if (entry) {
    clearInterval(entry.timer);
    callPushPulseTimers.delete(pulseKey);
  }
}

export function startIncomingCallPushPulse(params: {
  callId: string;
  conversationId: string;
  conversationTitle: string;
  callerName: string;
  withVideo: boolean;
  recipientUserIds: string[];
  callKind?: "direct_call" | "meeting";
  pulseKey?: string;
}): void {
  const key = params.pulseKey ?? params.callId;
  stopIncomingCallPushPulse(key);
  if (params.recipientUserIds.length === 0) return;

  const isMeeting = params.callKind === "meeting";
  const makePayload = (renotify: boolean): PushNotificationPayloadDTO => ({
    type: "incoming_call",
    title: isMeeting
      ? `Приглашение в созвон от ${params.callerName}`
      : params.withVideo
        ? `Видеозвонок от ${params.callerName}`
        : `Звонок от ${params.callerName}`,
    body: isMeeting
      ? `Созвон «${params.conversationTitle}» — нажмите, чтобы подключиться`
      : params.conversationTitle && params.conversationTitle !== params.callerName
        ? `Чат «${params.conversationTitle}» — нажмите, чтобы ответить`
        : "Нажмите, чтобы ответить в LSM.Comms",
    tag: `call-${params.callId}`,
    url: `/?openCall=${encodeURIComponent(params.callId)}&conv=${encodeURIComponent(params.conversationId)}`,
    renotify,
    requireInteraction: true,
    callId: params.callId,
    conversationId: params.conversationId,
    callerName: params.callerName,
    withVideo: params.withVideo,
    timestamp: new Date().toISOString(),
  });

  // Первый high-priority push — немедленно
  void sendPushToUsers(params.recipientUserIds, makePayload(true), {
    category: "calls",
    ttl: 45,
    urgency: "high",
  });

  // Повторные push-пинги каждые 7 сек (максимум 4 повтора = ~28 сек), чтобы на Android телефон вибрировал/сигналил
  let pulseCount = 0;
  const maxPulses = 4;
  const recipients = new Set(params.recipientUserIds);
  const interval = setInterval(() => {
    pulseCount += 1;
    if (pulseCount > maxPulses || recipients.size === 0) {
      stopIncomingCallPushPulse(key);
      return;
    }
    void sendPushToUsers(Array.from(recipients), makePayload(true), {
      category: "calls",
      ttl: 15,
      urgency: "high",
    });
  }, 7000);
  interval.unref?.();
  callPushPulseTimers.set(key, { timer: interval, recipients });
}

export async function sendCallEndedPush(
  recipientUserIds: string[],
  callId: string,
  conversationId: string,
  options?: { stopPulse?: boolean; pulseKey?: string },
): Promise<void> {
  const key = options?.pulseKey ?? callId;
  if (options?.stopPulse === false) {
    const entry = callPushPulseTimers.get(key);
    if (entry) {
      for (const uid of recipientUserIds) {
        entry.recipients.delete(uid);
      }
      if (entry.recipients.size === 0) {
        stopIncomingCallPushPulse(key);
      }
    }
  } else {
    stopIncomingCallPushPulse(key);
  }
  if (recipientUserIds.length === 0) return;
  await sendPushToUsers(
    recipientUserIds,
    {
      type: "call_ended",
      title: "",
      body: "",
      tag: `call-${callId}`,
      url: `/?openChat=${encodeURIComponent(conversationId)}`,
      callId,
      conversationId,
      timestamp: new Date().toISOString(),
    },
    {
      category: "calls",
      ttl: 30,
      urgency: "high",
    },
  );
}

export async function sendCallMissedPush(params: {
  recipientUserIds: string[];
  callId: string;
  conversationId: string;
  callerName: string;
  callKind?: "direct_call" | "meeting";
  conversationTitle?: string;
  pulseKey?: string;
}): Promise<void> {
  stopIncomingCallPushPulse(params.pulseKey ?? params.callId);
  if (params.recipientUserIds.length === 0) return;
  const isMeeting = params.callKind === "meeting";
  await sendPushToUsers(
    params.recipientUserIds,
    {
      type: "call_missed",
      title: isMeeting ? "Пропущенное приглашение в созвон" : "Пропущенный звонок",
      body: isMeeting && params.conversationTitle
        ? `${params.callerName} звал(а) вас в «${params.conversationTitle}»`
        : `${params.callerName} звонил(а) вам`,
      tag: `call-${params.callId}`,
      url: isMeeting ? "/" : `/?openChat=${encodeURIComponent(params.conversationId)}`,
      renotify: true,
      callId: params.callId,
      conversationId: params.conversationId,
      callerName: params.callerName,
      timestamp: new Date().toISOString(),
    },
    {
      category: "calls",
      ttl: 3600,
      urgency: "normal",
    },
  );
}

export async function sendNewMessagePush(params: {
  recipientUserIds: string[];
  conversationId: string;
  conversationTitle: string;
  senderName: string;
  messageType: string;
  content: string;
}): Promise<void> {
  if (params.recipientUserIds.length === 0) return;

  let snippet = params.content.trim();
  if (params.messageType === "sticker") snippet = "Стикер";
  else if (params.messageType === "gif") snippet = "GIF";
  else if (params.messageType === "voice") snippet = "Голосовое сообщение";
  else if (params.messageType === "media") snippet = snippet || "Медиафайл";
  else if (params.messageType === "file") snippet = snippet || "Файл";
  else if (params.messageType === "poll") snippet = snippet ? `Опрос: ${snippet}` : "Опрос";

  if (snippet.length > 140) {
    snippet = `${snippet.slice(0, 137)}...`;
  }

  const title =
    params.conversationTitle && params.conversationTitle !== params.senderName
      ? `${params.senderName} • ${params.conversationTitle}`
      : params.senderName;

  await sendPushToUsers(
    params.recipientUserIds,
    {
      type: "message",
      title,
      body: snippet || "Новое сообщение",
      tag: `chat-${params.conversationId}`,
      url: `/?openChat=${encodeURIComponent(params.conversationId)}`,
      renotify: true,
      conversationId: params.conversationId,
      timestamp: new Date().toISOString(),
    },
    {
      category: "messages",
      ttl: 3600,
      urgency: "normal",
    },
  );
}

export async function sendNewMailPush(params: {
  userId: string;
  fromName: string;
  subject: string;
  count?: number;
}): Promise<void> {
  const title =
    params.count && params.count > 1
      ? `Новые письма (${params.count})`
      : params.fromName || "Новая почта";
  const body =
    params.count && params.count > 1
      ? `Последнее: ${params.subject || "(Без темы)"}`
      : params.subject || "(Без темы)";

  await sendPushToUsers(
    [params.userId],
    {
      type: "mail",
      title,
      body,
      tag: "lsm-mail",
      url: "/?openSection=mail",
      renotify: true,
      timestamp: new Date().toISOString(),
    },
    {
      category: "mail",
      ttl: 3600,
      urgency: "normal",
    },
  );
}
