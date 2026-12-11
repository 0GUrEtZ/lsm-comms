import { randomUUID } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type {} from "@fastify/multipart";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { mediaLibraryKindSchema, type MediaLibraryItemDTO } from "@lsm/shared";
import { db } from "../db/index.js";
import { mediaLibraryItems } from "../db/schema.js";
import { extractBearerToken, verifyAuthToken } from "../services/auth.js";
import { streamS3ToFastifyReply, uploadObjectToS3 } from "../services/s3.js";
import { requireUser } from "./auth.js";

const MAX_MEDIA_LIBRARY_BYTES = 10 * 1024 * 1024; // 10 MiB
const ALLOWED_MIME_TYPES = new Set(["image/png", "image/webp", "image/gif", "image/jpeg"]);
const uuidSchema = z.string().uuid();

const BUILT_IN_STICKERS: MediaLibraryItemDTO[] = [
  { slug: "ok", title: "Ок!" },
  { slug: "on-call", title: "На созвоне" },
  { slug: "deploy", title: "В прод!" },
  { slug: "lgtm", title: "LGTM" },
  { slug: "coffee", title: "Кофе-брейк" },
  { slug: "fire", title: "Срочно!" },
  { slug: "thanks", title: "Спасибо!" },
  { slug: "thinking", title: "Думаю..." },
].map(({ slug, title }) => ({
  id: `builtin-sticker-${slug}`,
  kind: "sticker",
  packName: "Корпоративный",
  title,
  url: `/stickers/${slug}.png`,
  mimeType: "image/png",
  isBuiltIn: true,
}));

const BUILT_IN_GIFS: MediaLibraryItemDTO[] = [
  { slug: "thumbs-up", title: "Класс!" },
  { slug: "party", title: "Праздник" },
  { slug: "rocket", title: "Поехали!" },
  { slug: "fire", title: "Огонь!" },
  { slug: "clap", title: "Аплодисменты" },
  { slug: "check", title: "Готово" },
].map(({ slug, title }) => ({
  id: `builtin-gif-${slug}`,
  kind: "gif",
  packName: "Анимации",
  title,
  url: `/gifs/${slug}.gif`,
  mimeType: "image/gif",
  isBuiltIn: true,
}));

function sanitizeS3FileName(rawFilename: string): string {
  const base = path.basename(rawFilename || "media").replace(/[\x00-\x1F\x7F]/g, "").trim();
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const cleanStem = stem
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  const cleanExt = ext.replace(/[^a-zA-Z0-9.]+/g, "").slice(0, 16);
  return `${cleanStem || "media"}${cleanExt}`;
}

function isFileTooLargeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  const statusCode = (err as { statusCode?: number }).statusCode;
  return code === "FST_REQ_FILE_TOO_LARGE" || statusCode === 413;
}

function toMediaLibraryDTO(row: typeof mediaLibraryItems.$inferSelect): MediaLibraryItemDTO {
  return {
    id: row.id,
    kind: row.kind,
    packName: row.packName,
    title: row.title,
    url: `/api/v1/media-library/${row.id}`,
    mimeType: row.mimeType,
    isBuiltIn: false,
  };
}

export async function registerMediaLibraryRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/media-library", async (request, reply) => {
    const token = extractBearerToken(request.headers.authorization);
    const auth = token ? await verifyAuthToken(token) : null;
    if (!auth) {
      return reply.code(401).send({ error: "Unauthorized" });
    }

    const rows = await db
      .select()
      .from(mediaLibraryItems)
      .orderBy(desc(mediaLibraryItems.createdAt));

    const customItems = rows.map(toMediaLibraryDTO);
    const customStickers = customItems.filter((item) => item.kind === "sticker");
    const customGifs = customItems.filter((item) => item.kind === "gif");

    return reply.send({
      stickers: [...customStickers, ...BUILT_IN_STICKERS],
      gifs: [...customGifs, ...BUILT_IN_GIFS],
    });
  });

  app.post("/api/v1/media-library", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply
        .code(403)
        .send({ error: "Загрузка стикеров и GIF доступна только сотрудникам" });
    }

    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "Ожидается multipart/form-data запрос" });
    }

    let kindRaw: string | undefined;
    let titleRaw: string | undefined;
    let packNameRaw: string | undefined;
    let uploadedFile: { buffer: Buffer; filename: string; mimetype: string } | null = null;

    try {
      for await (const part of request.parts()) {
        if (part.type === "field") {
          const value = typeof part.value === "string" ? part.value : String(part.value ?? "");
          if (part.fieldname === "kind") {
            kindRaw = value;
          } else if (part.fieldname === "title") {
            titleRaw = value;
          } else if (part.fieldname === "packName") {
            packNameRaw = value;
          }
        } else if (part.type === "file") {
          if (!uploadedFile) {
            const buffer = await part.toBuffer();
            uploadedFile = {
              buffer,
              filename: part.filename || "media",
              mimetype: part.mimetype || "application/octet-stream",
            };
          } else {
            part.file.resume();
          }
        }
      }
    } catch (err) {
      if (isFileTooLargeError(err)) {
        return reply
          .code(413)
          .send({ error: "Размер файла превышает допустимый лимит (10 МБ)" });
      }
      throw err;
    }

    const parsedKind = mediaLibraryKindSchema.safeParse(kindRaw?.trim());
    if (!parsedKind.success) {
      return reply.code(400).send({ error: "Некорректный тип медиа (ожидается sticker или gif)" });
    }

    const title = titleRaw?.trim() ?? "";
    if (title.length < 1 || title.length > 80) {
      return reply.code(400).send({ error: "Укажите название от 1 до 80 символов" });
    }

    if (!uploadedFile) {
      return reply.code(400).send({ error: "Файл не передан" });
    }

    if (uploadedFile.buffer.length > MAX_MEDIA_LIBRARY_BYTES) {
      return reply
        .code(413)
        .send({ error: "Размер файла превышает допустимый лимит (10 МБ)" });
    }

    const mimeType = uploadedFile.mimetype.toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      return reply.code(400).send({
        error: "Неподдерживаемый формат файла. Допустимы: PNG, WebP, GIF, JPEG",
      });
    }

    const kind = parsedKind.data;
    const packName =
      packNameRaw?.trim().slice(0, 60) || (kind === "gif" ? "Анимации" : "Корпоративный");
    const safeName = sanitizeS3FileName(uploadedFile.filename);
    const s3Key = `media-library/${kind}/${randomUUID()}-${safeName}`;

    await uploadObjectToS3({
      key: s3Key,
      body: uploadedFile.buffer,
      contentType: mimeType,
    });

    const [inserted] = await db
      .insert(mediaLibraryItems)
      .values({
        kind,
        packName,
        title,
        s3Key,
        mimeType,
        createdById: auth.sub,
      })
      .returning();

    return reply.code(201).send({ item: toMediaLibraryDTO(inserted!) });
  });

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    "/api/v1/media-library/:id",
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
        return reply.code(404).send({ error: "Элемент медиабиблиотеки не найден" });
      }

      const [row] = await db
        .select()
        .from(mediaLibraryItems)
        .where(eq(mediaLibraryItems.id, parsedId.data))
        .limit(1);

      if (!row) {
        return reply.code(404).send({ error: "Элемент медиабиблиотеки не найден" });
      }

      return streamS3ToFastifyReply({
        key: row.s3Key,
        request,
        reply,
        fallbackContentType: row.mimeType,
        fileName: row.title,
        cacheControl: "private, max-age=31536000, immutable",
        etag: `"${row.id}"`,
      });
    },
  );
}
