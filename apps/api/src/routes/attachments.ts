import { randomUUID } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type {} from "@fastify/multipart";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AttachmentDTO, AttachmentKind } from "@lsm/shared";
import { db } from "../db/index.js";
import { attachments, messages } from "../db/schema.js";
import { getSocketServer } from "../realtime/socket.js";
import { extractBearerToken, verifyAuthToken } from "../services/auth.js";
import { scheduleLinkPreviewUnfurl } from "../services/link-preview.js";
import { checkAttachmentUploadQuota, getSystemSettings } from "../services/quotas.js";
import {
  deleteObjectFromS3,
  isInlineSafeMimeType,
  streamS3ToFastifyReply,
  uploadObjectToS3,
} from "../services/s3.js";
import { hydrateMessages } from "./conversations.js";
import {
  assertConversationAccess,
  markSenderReadAndNotifyNewMessage,
} from "./messenger.js";

const uuidSchema = z.string().uuid();

function sanitizeDisplayFileName(rawFilename: string): string {
  const base = path.basename(rawFilename || "file").replace(/[\x00-\x1F\x7F]/g, "").trim();
  return base || "file";
}

function sanitizeS3FileName(displayName: string): string {
  const ext = path.extname(displayName);
  const stem = displayName.slice(0, displayName.length - ext.length);
  const cleanStem = stem
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  const cleanExt = ext.replace(/[^a-zA-Z0-9.]+/g, "").slice(0, 16);
  return `${cleanStem || "file"}${cleanExt}`;
}

const SAFE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const SAFE_AUDIO_MIME_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/aac",
  "audio/x-m4a",
  "audio/mp3",
]);

function detectAttachmentKind(mimeType: string, isVoice = false): AttachmentKind {
  const normalized = mimeType.split(";")[0]!.trim().toLowerCase();
  if (isVoice || SAFE_AUDIO_MIME_TYPES.has(normalized)) return "audio";
  if (SAFE_IMAGE_MIME_TYPES.has(normalized)) return "image";
  if (normalized === "video/mp4" || normalized === "video/webm" || normalized === "video/quicktime") {
    return "video";
  }
  return "file";
}

function parseWaveformField(raw?: string): number[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const cleaned = parsed
      .slice(0, 64)
      .map((v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(4, Math.min(100, Math.round(v))) : 15));
    return cleaned.length > 0 ? cleaned : null;
  } catch {
    return null;
  }
}

function isFileTooLargeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  const statusCode = (err as { statusCode?: number }).statusCode;
  return code === "FST_REQ_FILE_TOO_LARGE" || statusCode === 413;
}

export async function registerAttachmentRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/attachments",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind === "connector") {
        return reply.code(403).send({ error: "Forbidden" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "post");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      if (!request.isMultipart()) {
        return reply.code(400).send({ error: "Ожидается multipart/form-data запрос" });
      }

      const settings = await getSystemSettings();
      const maxAttachmentBytes = Math.max(1, settings.maxAttachmentMb) * 1024 * 1024;

      let caption: string | undefined;
      let replyToIdRaw: string | undefined;
      let isVoice = false;
      let durationSecRaw: string | undefined;
      let waveformRaw: string | undefined;
      const uploadedFiles: Array<{ buffer: Buffer; filename: string; mimetype: string }> = [];

      try {
        for await (const part of request.parts({
          limits: {
            fileSize: maxAttachmentBytes,
            files: 10,
          },
        })) {
          if (part.type === "field") {
            const value = typeof part.value === "string" ? part.value : String(part.value ?? "");
            if (part.fieldname === "caption") {
              caption = value;
            } else if (part.fieldname === "replyToId") {
              replyToIdRaw = value;
            } else if (part.fieldname === "isVoice") {
              isVoice = value === "true" || value === "1";
            } else if (part.fieldname === "durationSec") {
              durationSecRaw = value;
            } else if (part.fieldname === "waveform") {
              waveformRaw = value;
            }
          } else if (part.type === "file") {
            if (uploadedFiles.length < 10) {
              const buffer = await part.toBuffer();
              uploadedFiles.push({
                buffer,
                filename: part.filename || "file",
                mimetype: part.mimetype || "application/octet-stream",
              });
            } else {
              part.file.resume();
            }
          }
        }
      } catch (err) {
        if (isFileTooLargeError(err)) {
          return reply.code(413).send({
            error: `Размер файла превышает допустимый лимит (${settings.maxAttachmentMb} МБ)`,
          });
        }
        throw err;
      }

      if (uploadedFiles.length === 0) {
        return reply.code(400).send({ error: "Файл не передан" });
      }
      if (caption && caption.length > 8000) {
        return reply.code(400).send({ error: "Подпись не может превышать 8000 символов" });
      }
      const quotaCheck = await checkAttachmentUploadQuota({
        userId: auth.kind === "user" ? auth.sub : null,
        fileSizes: uploadedFiles.map((f) => f.buffer.length),
      });
      if (!quotaCheck.ok) {
        return reply.code(quotaCheck.status).send({ error: quotaCheck.error });
      }
      let totalBytes = 0;
      for (const file of uploadedFiles) {
        if (file.buffer.length > maxAttachmentBytes) {
          return reply.code(413).send({
            error: `Размер файла превышает допустимый лимит (${settings.maxAttachmentMb} МБ)`,
          });
        }
        totalBytes += file.buffer.length;
      }
      if (totalBytes > maxAttachmentBytes * 2) {
        return reply.code(413).send({
          error: `Суммарный размер файлов в одном сообщении превышает ${settings.maxAttachmentMb * 2} МБ`,
        });
      }

      let validReplyToId: string | null = null;
      if (replyToIdRaw) {
        const parsedReplyId = uuidSchema.safeParse(replyToIdRaw.trim());
        if (parsedReplyId.success) {
          const [parent] = await db
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.id, parsedReplyId.data),
                eq(messages.conversationId, request.params.id),
              ),
            )
            .limit(1);
          if (parent) {
            validReplyToId = parent.id;
          }
        }
      }

      const parsedDuration =
        durationSecRaw !== undefined && durationSecRaw.trim() !== ""
          ? Math.max(0, Math.min(3600, Math.round(Number(durationSecRaw))))
          : null;
      const durationSec = Number.isFinite(parsedDuration) ? parsedDuration : null;
      const waveform = parseWaveformField(waveformRaw);

      const uploadedS3Keys: string[] = [];
      let insertedMessage: typeof messages.$inferSelect;
      let insertedAttachments: Array<typeof attachments.$inferSelect>;

      try {
        const preparedFiles = await Promise.all(
          uploadedFiles.map(async (file) => {
            const displayFileName = sanitizeDisplayFileName(file.filename);
            const safeName = sanitizeS3FileName(displayFileName);
            const mimeType = file.mimetype || (isVoice ? "audio/webm" : "application/octet-stream");
            const kind = detectAttachmentKind(mimeType, isVoice);
            const s3Key = `attachments/${request.params.id}/${randomUUID()}-${safeName}`;

            await uploadObjectToS3({
              key: s3Key,
              body: file.buffer,
              contentType: mimeType,
            });
            uploadedS3Keys.push(s3Key);

            return {
              displayFileName,
              mimeType,
              kind,
              s3Key,
              sizeBytes: file.buffer.length,
            };
          }),
        );

        const hasMedia = preparedFiles.some((f) => f.kind === "image" || f.kind === "video");
        const messageType = isVoice ? "voice" : hasMedia ? "media" : "file";
        const fallbackContent = isVoice
          ? "Голосовое сообщение"
          : preparedFiles.length === 1
            ? preparedFiles[0]!.displayFileName
            : `Файлы (${preparedFiles.length})`;

        const senderId = auth.kind === "user" ? auth.sub : null;
        const senderName = auth.displayName;
        const senderRole = auth.kind === "user" ? auth.role : "guest";

        const txResult = await db.transaction(async (tx) => {
          const [msg] = await tx
            .insert(messages)
            .values({
              conversationId: request.params.id,
              senderId,
              senderName,
              senderRole,
              type: messageType,
              content: caption?.trim() || fallbackContent,
              replyToId: validReplyToId,
            })
            .returning();

          const atts = await tx
            .insert(attachments)
            .values(
              preparedFiles.map((f, idx) => ({
                messageId: msg!.id,
                conversationId: request.params.id,
                s3Key: f.s3Key,
                fileName: f.displayFileName,
                mimeType: f.mimeType,
                sizeBytes: f.sizeBytes,
                kind: f.kind,
                durationSec: idx === 0 && f.kind === "audio" ? durationSec : null,
                waveform: idx === 0 && f.kind === "audio" ? waveform : null,
              })),
            )
            .returning();

          return { msg: msg!, atts };
        });

        insertedMessage = txResult.msg;
        insertedAttachments = txResult.atts;
      } catch (err) {
        if (uploadedS3Keys.length > 0) {
          await Promise.allSettled(uploadedS3Keys.map((key) => deleteObjectFromS3(key)));
        }
        throw err;
      }

      const senderId = auth.kind === "user" ? auth.sub : null;
      const [dto] = await hydrateMessages([insertedMessage], senderId);
      const attachmentDtos: AttachmentDTO[] = insertedAttachments.map((att) => ({
        id: att.id,
        messageId: att.messageId,
        fileName: att.fileName,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        kind: att.kind,
        url: `/api/v1/attachments/${att.id}`,
        durationSec: att.durationSec,
        waveform: att.waveform,
      }));

      getSocketServer()?.to(`conversation:${request.params.id}`).emit("message:new", dto!);
      void markSenderReadAndNotifyNewMessage(request.params.id, dto!);
      if (caption?.trim() && !isVoice) {
        scheduleLinkPreviewUnfurl({
          messageId: insertedMessage.id,
          conversationId: request.params.id,
          content: insertedMessage.content,
        });
      }

      return reply.code(201).send({
        message: dto,
        attachment: attachmentDtos[0],
        attachments: attachmentDtos,
      });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { token?: string; download?: string } }>(
    "/api/v1/attachments/:id",
    async (request, reply) => {
      const queryToken =
        typeof request.query.token === "string" && request.query.token.trim().length > 0
          ? request.query.token.trim()
          : null;
      const token = extractBearerToken(request.headers.authorization) ?? queryToken;
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      const parsedId = uuidSchema.safeParse(request.params.id);
      if (!parsedId.success) {
        return reply.code(404).send({ error: "Вложение не найдено" });
      }

      const [row] = await db
        .select()
        .from(attachments)
        .where(eq(attachments.id, parsedId.data))
        .limit(1);

      if (!row) {
        return reply.code(404).send({ error: "Вложение не найдено" });
      }

      const access = await assertConversationAccess(auth, row.conversationId, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const download = request.query.download === "1";
      const isInlineSafe = !download && isInlineSafeMimeType(row.mimeType);

      return streamS3ToFastifyReply({
        key: row.s3Key,
        request,
        reply,
        fallbackContentType: row.mimeType,
        fileName: row.fileName,
        download,
        ...(isInlineSafe
          ? {
              cacheControl: "private, max-age=31536000, immutable",
              etag: `"${row.id}"`,
            }
          : {}),
      });
    },
  );
}
