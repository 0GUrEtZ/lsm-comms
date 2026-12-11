import { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { FastifyReply, FastifyRequest } from "fastify";
import { env } from "../env.js";

const s3Client = new S3Client({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  },
});

export async function uploadObjectToS3(input: {
  key: string;
  body: Buffer;
  contentType: string;
}): Promise<void> {
  await s3Client.send(
    new PutObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: input.key,
      Body: input.body,
      ContentType: input.contentType,
    }),
  );
}

export async function uploadStreamToS3(input: {
  key: string;
  body: Readable;
  contentLength: number;
  contentType: string;
}): Promise<void> {
  await s3Client.send(
    new PutObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: input.key,
      Body: input.body,
      ContentLength: input.contentLength,
      ContentType: input.contentType,
    }),
  );
}

export async function deleteObjectFromS3(key: string): Promise<void> {
  try {
    await s3Client.send(
      new DeleteObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
      }),
    );
  } catch (err) {
    const status = getS3StatusCode(err);
    const name = getS3ErrorName(err);
    if (status === 404 || name === "NoSuchKey" || name === "NotFound") {
      return;
    }
    throw err;
  }
}

export async function headObjectSizeFromS3(key: string): Promise<number | null> {
  try {
    const res = await s3Client.send(
      new HeadObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
      }),
    );
    return typeof res.ContentLength === "number" && Number.isFinite(res.ContentLength)
      ? res.ContentLength
      : null;
  } catch {
    return null;
  }
}

export async function getObjectFromS3(input: { key: string; range?: string }) {
  const res = await s3Client.send(
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: input.key,
      ...(input.range ? { Range: input.range } : {}),
    }),
  );

  return {
    body: res.Body,
    contentType: res.ContentType,
    contentLength: res.ContentLength,
    contentRange: res.ContentRange,
    acceptRanges: res.AcceptRanges,
    statusCode: input.range && res.ContentRange ? 206 : 200,
  };
}

function buildContentDisposition(fileName: string, download: boolean): string {
  const dispositionType = download ? "attachment" : "inline";
  const asciiFallback =
    fileName
      .replace(/[^\x20-\x7E]/g, "_")
      .replace(/["\\]/g, "_")
      .trim() || "file";
  const encoded = encodeURIComponent(fileName);
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

const INLINE_SAFE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/mp4",
  "audio/x-m4a",
]);

export function isInlineSafeMimeType(mimeType: string): boolean {
  const normalized = mimeType.split(";")[0]!.trim().toLowerCase();
  return INLINE_SAFE_MIME_TYPES.has(normalized);
}

function normalizeEtag(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith('W/"')) {
    return trimmed;
  }
  return `"${trimmed.replace(/"/g, "")}"`;
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const target = etag.replace(/^W\//, "");
  return raw
    .split(",")
    .map((part) => part.trim())
    .some((candidate) => candidate === "*" || candidate.replace(/^W\//, "") === target);
}

function getS3StatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const meta = (err as { $metadata?: { httpStatusCode?: number } }).$metadata;
  return meta?.httpStatusCode;
}

function getS3ErrorName(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  return String((err as { name?: string; Code?: string }).name ?? (err as { Code?: string }).Code ?? "");
}

export async function streamS3ToFastifyReply(input: {
  key: string;
  request: FastifyRequest;
  reply: FastifyReply;
  fallbackContentType?: string;
  fileName: string;
  download?: boolean;
  etag?: string;
  cacheControl?: string;
  extraHeaders?: Record<string, string>;
}) {
  const normalizedEtag = input.etag ? normalizeEtag(input.etag) : undefined;
  const rangeHeader =
    typeof input.request.headers.range === "string" ? input.request.headers.range : undefined;

  if (
    normalizedEtag &&
    !rangeHeader &&
    matchesIfNoneMatch(input.request.headers["if-none-match"], normalizedEtag)
  ) {
    input.reply.header("ETag", normalizedEtag);
    input.reply.header("Cache-Control", input.cacheControl ?? "private, no-store");
    if (input.extraHeaders) {
      for (const [hdr, val] of Object.entries(input.extraHeaders)) {
        input.reply.header(hdr, val);
      }
    }
    return input.reply.code(304).send();
  }

  try {
    const obj = await getObjectFromS3({ key: input.key, range: rangeHeader });
    if (!obj.body) {
      return input.reply.code(404).send({ error: "Файл не найден" });
    }

    const rawType = obj.contentType || input.fallbackContentType || "application/octet-stream";
    const resolvedContentType = rawType.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
    const isInlineSafe = INLINE_SAFE_MIME_TYPES.has(resolvedContentType);
    const forceDownload = Boolean(input.download) || !isInlineSafe;
    const effectiveCacheControl =
      !input.download && !isInlineSafe
        ? "private, no-store"
        : (input.cacheControl ?? "private, no-store");

    input.reply.code(obj.statusCode);
    input.reply.header("Content-Type", resolvedContentType);
    input.reply.header("Accept-Ranges", obj.acceptRanges || "bytes");
    input.reply.header(
      "Content-Disposition",
      buildContentDisposition(input.fileName, forceDownload),
    );
    input.reply.header("X-Content-Type-Options", "nosniff");
    input.reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    input.reply.header("Cache-Control", effectiveCacheControl);
    if (normalizedEtag && effectiveCacheControl !== "private, no-store") {
      input.reply.header("ETag", normalizedEtag);
    }
    if (input.extraHeaders) {
      for (const [hdr, val] of Object.entries(input.extraHeaders)) {
        input.reply.header(hdr, val);
      }
    }

    if (typeof obj.contentLength === "number") {
      input.reply.header("Content-Length", String(obj.contentLength));
    }
    if (obj.contentRange) {
      input.reply.header("Content-Range", obj.contentRange);
    }

    if (obj.body instanceof Readable) {
      return input.reply.send(obj.body);
    }
    if (typeof (obj.body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray === "function") {
      const bytes = await (obj.body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
      return input.reply.send(Buffer.from(bytes));
    }
    return input.reply.send(obj.body);
  } catch (err) {
    const status = getS3StatusCode(err);
    const name = getS3ErrorName(err);
    if (status === 404 || name === "NoSuchKey" || name === "NotFound") {
      return input.reply.code(404).send({ error: "Файл не найден в хранилище" });
    }
    if (status === 416 || name === "InvalidRange") {
      return input.reply.code(416).send({ error: "Некорректный Range-запрос" });
    }
    throw err;
  }
}
