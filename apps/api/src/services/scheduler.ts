import { and, asc, eq, lte } from "drizzle-orm";
import type { ChatMessageDTO } from "@lsm/shared";
import { db } from "../db/index.js";
import { messages, scheduledMessages, users } from "../db/schema.js";
import { getSocketServer } from "../realtime/socket.js";
import { hydrateMessages } from "../routes/conversations.js";
import {
  assertConversationAccess,
  markSenderReadAndNotifyNewMessage,
} from "../routes/messenger.js";
import { scheduleLinkPreviewUnfurl } from "./link-preview.js";

export async function dispatchScheduledMessageById(
  scheduledId: string,
): Promise<ChatMessageDTO | null> {
  const [candidate] = await db
    .select()
    .from(scheduledMessages)
    .where(
      and(
        eq(scheduledMessages.id, scheduledId),
        eq(scheduledMessages.status, "pending"),
      ),
    )
    .limit(1);

  if (!candidate) {
    return null;
  }

  const [sender] = await db
    .select({
      id: users.id,
      role: users.role,
      displayName: users.displayName,
      isBlocked: users.isBlocked,
    })
    .from(users)
    .where(eq(users.id, candidate.senderId))
    .limit(1);

  if (!sender || sender.isBlocked) {
    await db
      .update(scheduledMessages)
      .set({ status: "cancelled" })
      .where(and(eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.status, "pending")));
    if (sender?.isBlocked) {
      getSocketServer()?.to(`user:${candidate.senderId}`).emit("scheduled:updated", {
        conversationId: candidate.conversationId,
      });
    }
    return null;
  }

  const access = await assertConversationAccess(
    {
      kind: "user",
      sub: sender.id,
      role: sender.role,
      displayName: sender.displayName,
    },
    candidate.conversationId,
    "post",
  );

  if (!access.ok) {
    await db
      .update(scheduledMessages)
      .set({ status: "cancelled" })
      .where(and(eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.status, "pending")));
    getSocketServer()?.to(`user:${candidate.senderId}`).emit("scheduled:updated", {
      conversationId: candidate.conversationId,
    });
    return null;
  }

  const now = new Date();
  const txResult = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(scheduledMessages)
      .set({
        status: "sent",
        sentAt: now,
      })
      .where(
        and(
          eq(scheduledMessages.id, scheduledId),
          eq(scheduledMessages.status, "pending"),
        ),
      )
      .returning();

    if (!claimed) {
      return null;
    }

    const [inserted] = await tx
      .insert(messages)
      .values({
        conversationId: claimed.conversationId,
        senderId: claimed.senderId,
        senderName: claimed.senderName,
        senderRole: claimed.senderRole,
        type: claimed.type,
        content: claimed.content,
        replyToId: claimed.replyToId,
      })
      .returning();

    await tx
      .update(scheduledMessages)
      .set({ sentMessageId: inserted!.id })
      .where(eq(scheduledMessages.id, claimed.id));

    return { claimed, inserted: inserted! };
  });

  if (!txResult) {
    return null;
  }

  const { claimed, inserted } = txResult;
  const [dto] = await hydrateMessages([inserted], claimed.senderId);
  const io = getSocketServer();
  io?.to(`conversation:${claimed.conversationId}`).emit("message:new", dto!);
  io?.to(`user:${claimed.senderId}`).emit("scheduled:updated", {
    conversationId: claimed.conversationId,
  });
  void markSenderReadAndNotifyNewMessage(claimed.conversationId, dto!);

  if (claimed.type === "text") {
    scheduleLinkPreviewUnfurl({
      messageId: inserted.id,
      conversationId: claimed.conversationId,
      content: claimed.content,
    });
  }

  return dto!;
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let isPolling = false;

async function pollDueScheduledMessages(): Promise<void> {
  if (isPolling) return;
  isPolling = true;
  try {
    const dueRows = await db
      .select({ id: scheduledMessages.id })
      .from(scheduledMessages)
      .where(
        and(
          eq(scheduledMessages.status, "pending"),
          lte(scheduledMessages.scheduledFor, new Date()),
        ),
      )
      .orderBy(asc(scheduledMessages.scheduledFor))
      .limit(20);

    for (const row of dueRows) {
      try {
        await dispatchScheduledMessageById(row.id);
      } catch (err) {
        console.error("[scheduler] Failed to dispatch scheduled message", row.id, err);
      }
    }
  } catch {
    // Ignore transient errors before db:push or during shutdown
  } finally {
    isPolling = false;
  }
}

export function startScheduledMessagesDispatcher(intervalMs = 2000): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void pollDueScheduledMessages();
  }, intervalMs);
  schedulerTimer.unref?.();
}
