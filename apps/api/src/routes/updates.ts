import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {} from "@fastify/multipart";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  clientReleaseChannelSchema,
  clientReleasePlatformSchema,
  semverStringSchema,
  updateClientReleaseSchema,
  type ClientReleaseChannel,
  type ClientReleaseDTO,
  type ClientReleasePlatform,
  type LatestClientReleasesDTO,
  type UpdateCheckResponseDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import { clientReleases, users } from "../db/schema.js";
import { recordAuditLog } from "../services/audit.js";
import { extractBearerToken, verifyAuthToken, type UserTokenPayload } from "../services/auth.js";
import {
  deleteObjectFromS3,
  streamS3ToFastifyReply,
  uploadStreamToS3,
} from "../services/s3.js";
import { requireUser } from "./auth.js";

const MAX_RELEASE_BYTES = 300 * 1024 * 1024; // 300 MiB
const uuidSchema = z.string().uuid();

const checkQuerySchema = z.object({
  platform: clientReleasePlatformSchema,
  version: semverStringSchema,
  build: z.coerce.number().int().min(0).optional(),
  channel: clientReleaseChannelSchema.default("stable"),
});

const latestQuerySchema = z.object({
  channel: clientReleaseChannelSchema.default("stable"),
});

const electronFeedParamsSchema = z.object({
  channel: clientReleaseChannelSchema,
});

const electronFileParamsSchema = z.object({
  channel: clientReleaseChannelSchema,
  fileName: z.string().min(1).max(255),
});

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
}

function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/i, "");
  const [core, pre] = trimmed.split("-", 2);
  const parts = (core || "").split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return {
    major: nums[0]!,
    minor: nums[1]!,
    patch: nums[2]!,
    prerelease: pre ? pre.split(".") : null,
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a.localeCompare(b);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;

  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const segA = pa.prerelease[i];
    const segB = pb.prerelease[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    const numA = /^\d+$/.test(segA) ? Number(segA) : null;
    const numB = /^\d+$/.test(segB) ? Number(segB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA - numB;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else {
      const cmp = segA.localeCompare(segB);
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}

function isVersionNewer(
  candidateVersion: string,
  candidateBuild: number,
  currentVersion: string,
  currentBuild?: number,
): boolean {
  const cmp = compareSemver(candidateVersion, currentVersion);
  if (cmp !== 0) {
    return cmp > 0;
  }
  if (currentBuild !== undefined && Number.isFinite(currentBuild)) {
    return candidateBuild > currentBuild;
  }
  return false;
}

function isMandatoryForClient(
  release: Pick<ClientReleaseDTO, "mandatory" | "minSupportedVersion">,
  currentVersion: string,
): boolean {
  if (release.mandatory) return true;
  if (release.minSupportedVersion && compareSemver(currentVersion, release.minSupportedVersion) < 0) {
    return true;
  }
  return false;
}

function sanitizeReleaseFileName(raw: string): string {
  const base = path
    .basename(raw || "release.bin")
    .replace(/[\x00-\x1F\x7F/\\]+/g, "_")
    .replace(/\.\.+/g, ".")
    .trim();
  return base || "release.bin";
}

function detectReleaseContentType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case ".apk":
      return "application/vnd.android.package-archive";
    case ".dmg":
      return "application/x-apple-diskimage";
    case ".exe":
      return "application/vnd.microsoft.portable-executable";
    case ".zip":
      return "application/zip";
    default:
      return "application/octet-stream";
  }
}

function isAllowedExtensionForPlatform(
  platform: ClientReleasePlatform,
  fileName: string,
): boolean {
  const ext = path.extname(fileName).toLowerCase();
  if (platform === "desktop_mac_arm64" || platform === "desktop_mac_x64") {
    return ext === ".dmg" || ext === ".zip";
  }
  if (platform === "desktop_win_x64" || platform === "desktop_win_portable") {
    return ext === ".exe";
  }
  if (platform === "android_arm64" || platform === "android_universal") {
    return ext === ".apk";
  }
  return false;
}

function toClientReleaseDto(
  row: typeof clientReleases.$inferSelect,
  publishedByName: string | null,
): ClientReleaseDTO {
  return {
    id: row.id,
    platform: row.platform,
    channel: row.channel,
    version: row.version,
    versionCode: row.versionCode,
    minSupportedVersion: row.minSupportedVersion ?? null,
    mandatory: row.mandatory,
    releaseNotes: row.releaseNotes,
    fileName: row.fileName,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    sha512Base64: row.sha512Base64,
    contentType: row.contentType,
    isActive: row.isActive,
    downloadUrl: `/api/v1/updates/download/${row.id}/${encodeURIComponent(row.fileName)}`,
    publishedById: row.publishedById ?? null,
    publishedByName,
    createdAt: row.createdAt.toISOString(),
  };
}

function sortReleasesDesc(rows: ClientReleaseDTO[]): ClientReleaseDTO[] {
  return [...rows].sort((a, b) => {
    const semverDiff = compareSemver(b.version, a.version);
    if (semverDiff !== 0) return semverDiff;
    if (b.versionCode !== a.versionCode) return b.versionCode - a.versionCode;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
}

async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<UserTokenPayload | null> {
  const auth = await requireUser(request, reply);
  if (!auth) return null;
  if (auth.role !== "admin") {
    await reply.code(403).send({ error: "Требуются права администратора" });
    return null;
  }
  return auth;
}

function formatElectronYaml(release: ClientReleaseDTO): string {
  const encodedFile = encodeURIComponent(release.fileName);
  return [
    `version: ${release.version}`,
    "files:",
    `  - url: ${encodedFile}`,
    `    sha512: ${release.sha512Base64}`,
    `    size: ${release.sizeBytes}`,
    `path: ${encodedFile}`,
    `sha512: ${release.sha512Base64}`,
    `releaseDate: '${release.createdAt}'`,
    "",
  ].join("\n");
}

function isFileTooLargeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  const statusCode = (err as { statusCode?: number }).statusCode;
  return code === "FST_REQ_FILE_TOO_LARGE" || statusCode === 413;
}

export async function registerUpdateRoutes(app: FastifyInstance): Promise<void> {
  // Публичная проверка наличия обновления для конкретного клиента
  app.get("/api/v1/updates/check", async (request, reply) => {
    const parsed = checkQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid update query", details: parsed.error.flatten() });
    }

    const { platform, version, build, channel } = parsed.data;
    const rows = await db
      .select({
        release: clientReleases,
        publishedByName: users.displayName,
      })
      .from(clientReleases)
      .leftJoin(users, eq(clientReleases.publishedById, users.id))
      .where(
        and(
          eq(clientReleases.platform, platform),
          eq(clientReleases.channel, channel),
          eq(clientReleases.isActive, true),
        ),
      );

    const sorted = sortReleasesDesc(
      rows.map((r) => toClientReleaseDto(r.release, r.publishedByName ?? null)),
    );
    const latest = sorted[0] ?? null;

    const updateAvailable = latest
      ? isVersionNewer(latest.version, latest.versionCode, version, build)
      : false;
    const mandatory = updateAvailable && latest ? isMandatoryForClient(latest, version) : false;

    reply.header("Cache-Control", "no-store");
    const response: UpdateCheckResponseDTO = {
      updateAvailable,
      mandatory,
      currentVersion: version,
      ...(build !== undefined ? { currentBuild: build } : {}),
      latest,
    };
    return reply.send(response);
  });

  // Последние активные релизы по всем платформам (для страницы скачивания / клиентов)
  app.get("/api/v1/updates/latest", async (request, reply) => {
    const parsed = latestQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid query", details: parsed.error.flatten() });
    }
    const { channel } = parsed.data;

    const rows = await db
      .select({
        release: clientReleases,
        publishedByName: users.displayName,
      })
      .from(clientReleases)
      .leftJoin(users, eq(clientReleases.publishedById, users.id))
      .where(and(eq(clientReleases.channel, channel), eq(clientReleases.isActive, true)));

    const byPlatform = new Map<ClientReleasePlatform, ClientReleaseDTO[]>();
    for (const row of rows) {
      const dto = toClientReleaseDto(row.release, row.publishedByName ?? null);
      const list = byPlatform.get(dto.platform) ?? [];
      list.push(dto);
      byPlatform.set(dto.platform, list);
    }

    const releases: ClientReleaseDTO[] = [];
    for (const list of byPlatform.values()) {
      const sorted = sortReleasesDesc(list);
      if (sorted[0]) releases.push(sorted[0]);
    }

    reply.header("Cache-Control", "no-store");
    const payload: LatestClientReleasesDTO = { channel, releases };
    return reply.send(payload);
  });

  // Скачивание файла релиза (потоковое из SeaweedFS S3, поддерживает Range и X-Checksum-SHA256)
  async function handleDownloadById(id: string, request: FastifyRequest, reply: FastifyReply) {
    if (!uuidSchema.safeParse(id).success) {
      return reply.code(400).send({ error: "Некорректный ID релиза" });
    }

    const [row] = await db
      .select()
      .from(clientReleases)
      .where(eq(clientReleases.id, id))
      .limit(1);

    if (!row) {
      return reply.code(404).send({ error: "Релиз не найден" });
    }

    if (!row.isActive) {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || auth.kind !== "user" || auth.role !== "admin") {
        return reply.code(404).send({ error: "Релиз снят с публикации" });
      }
    }

    return streamS3ToFastifyReply({
      key: row.s3Key,
      request,
      reply,
      fallbackContentType: row.contentType,
      fileName: row.fileName,
      download: true,
      cacheControl: "public, max-age=3600, immutable",
      extraHeaders: {
        "X-Checksum-SHA256": row.sha256,
      },
    });
  }

  app.get<{ Params: { id: string } }>("/api/v1/updates/download/:id", async (request, reply) => {
    return handleDownloadById(request.params.id, request, reply);
  });

  app.get<{ Params: { id: string; fileName: string } }>(
    "/api/v1/updates/download/:id/:fileName",
    async (request, reply) => {
      return handleDownloadById(request.params.id, request, reply);
    },
  );

  // Совместимость с electron-updater Generic Provider (latest.yml / latest-mac.yml)
  async function sendElectronManifest(
    channel: ClientReleaseChannel,
    platform: ClientReleasePlatform,
    reply: FastifyReply,
  ) {
    const rows = await db
      .select({
        release: clientReleases,
        publishedByName: users.displayName,
      })
      .from(clientReleases)
      .leftJoin(users, eq(clientReleases.publishedById, users.id))
      .where(
        and(
          eq(clientReleases.channel, channel),
          eq(clientReleases.platform, platform),
          eq(clientReleases.isActive, true),
        ),
      );

    const sorted = sortReleasesDesc(
      rows.map((r) => toClientReleaseDto(r.release, r.publishedByName ?? null)),
    );
    const latest = sorted[0];
    if (!latest) {
      return reply.code(404).send({ error: "Активный релиз не найден" });
    }

    reply.header("Content-Type", "text/yaml; charset=utf-8");
    reply.header("Cache-Control", "no-store");
    return reply.send(formatElectronYaml(latest));
  }

  app.get<{ Params: { channel: string } }>(
    "/api/v1/updates/electron/:channel/latest.yml",
    async (request, reply) => {
      const parsed = electronFeedParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid update channel" });
      }
      return sendElectronManifest(parsed.data.channel, "desktop_win_x64", reply);
    },
  );

  app.get<{ Params: { channel: string }; Querystring: { arch?: string } }>(
    "/api/v1/updates/electron/:channel/latest-mac.yml",
    async (request, reply) => {
      const parsed = electronFeedParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid update channel" });
      }
      const rawArch = request.query.arch?.trim().toLowerCase();
      let platform: ClientReleasePlatform = "desktop_mac_arm64";
      if (rawArch) {
        if (rawArch === "x64" || rawArch === "x86_64") {
          platform = "desktop_mac_x64";
        } else if (rawArch === "arm64" || rawArch === "aarch64") {
          platform = "desktop_mac_arm64";
        } else {
          return reply.code(400).send({ error: "Invalid macOS architecture" });
        }
      }
      return sendElectronManifest(parsed.data.channel, platform, reply);
    },
  );

  app.get<{ Params: { channel: string; fileName: string } }>(
    "/api/v1/updates/electron/:channel/:fileName",
    async (request, reply) => {
      const parsed = electronFileParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid electron feed parameters" });
      }
      const { channel, fileName } = parsed.data;
      let decodedFileName: string;
      try {
        decodedFileName = decodeURIComponent(fileName);
      } catch {
        return reply.code(400).send({ error: "Invalid file name encoding" });
      }
      const safeName = sanitizeReleaseFileName(decodedFileName);

      const [row] = await db
        .select()
        .from(clientReleases)
        .where(
          and(
            eq(clientReleases.channel, channel),
            eq(clientReleases.fileName, safeName),
            eq(clientReleases.isActive, true),
          ),
        )
        .orderBy(desc(clientReleases.createdAt))
        .limit(1);

      if (!row) {
        return reply.code(404).send({ error: "Файл релиза не найден" });
      }

      return streamS3ToFastifyReply({
        key: row.s3Key,
        request,
        reply,
        fallbackContentType: row.contentType,
        fileName: row.fileName,
        download: true,
        cacheControl: "public, max-age=3600, immutable",
        extraHeaders: {
          "X-Checksum-SHA256": row.sha256,
        },
      });
    },
  );

  // --- Админские маршруты управления релизами ---

  app.get("/api/v1/admin/releases", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    const rows = await db
      .select({
        release: clientReleases,
        publishedByName: users.displayName,
      })
      .from(clientReleases)
      .leftJoin(users, eq(clientReleases.publishedById, users.id))
      .orderBy(desc(clientReleases.createdAt));

    const releases = rows.map((r) => toClientReleaseDto(r.release, r.publishedByName ?? null));
    return reply.send({ releases });
  });

  app.post("/api/v1/admin/releases", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "Ожидается multipart/form-data запрос с файлом релиза" });
    }

    const tmpPath = path.join(os.tmpdir(), `lsm-release-${randomUUID()}.bin`);
    let hasFile = false;
    let rawFilename = "";
    let sizeBytes = 0;
    let sha256 = "";
    let sha512Base64 = "";
    const fields: Record<string, string> = {};

    try {
      const parts = request.parts({
        limits: {
          fileSize: MAX_RELEASE_BYTES,
          files: 1,
          fields: 20,
        },
      });

      for await (const part of parts) {
        if (part.type === "field") {
          fields[part.fieldname] =
            typeof part.value === "string" ? part.value : String(part.value ?? "");
        } else if (part.type === "file") {
          if (hasFile) {
            await part.toBuffer().catch(() => {});
            return reply.code(400).send({ error: "Допускается загрузка только одного файла за раз" });
          }
          hasFile = true;
          rawFilename = part.filename || "release.bin";

          const hash256 = createHash("sha256");
          const hash512 = createHash("sha512");
          const meter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              sizeBytes += chunk.length;
              hash256.update(chunk);
              hash512.update(chunk);
              callback(null, chunk);
            },
          });

          await pipeline(part.file, meter, fs.createWriteStream(tmpPath));
          if (part.file.truncated) {
            return reply.code(413).send({
              error: `Файл превышает максимальный размер ${Math.round(MAX_RELEASE_BYTES / (1024 * 1024))} МБ`,
            });
          }

          sha256 = hash256.digest("hex");
          sha512Base64 = hash512.digest("base64");
        }
      }

      if (!hasFile || sizeBytes <= 0) {
        return reply.code(400).send({ error: "Не передан файл релиза или файл пуст" });
      }

      const metaSchema = z.object({
        platform: clientReleasePlatformSchema,
        channel: clientReleaseChannelSchema.default("stable"),
        version: semverStringSchema,
        versionCode: z.coerce.number().int().min(1).default(1),
        minSupportedVersion: semverStringSchema.nullable().optional(),
        mandatory: z
          .union([z.boolean(), z.string()])
          .transform((v) => v === true || v === "true" || v === "1" || v === "on")
          .default(false),
        releaseNotes: z.string().max(10000).default(""),
      });

      const parsedMeta = metaSchema.safeParse({
        platform: fields.platform,
        channel: fields.channel || "stable",
        version: fields.version,
        versionCode: fields.versionCode || 1,
        minSupportedVersion: fields.minSupportedVersion?.trim()
          ? fields.minSupportedVersion.trim()
          : null,
        mandatory: fields.mandatory ?? false,
        releaseNotes: fields.releaseNotes ?? "",
      });

      if (!parsedMeta.success) {
        return reply
          .code(400)
          .send({ error: "Некорректные метаданные релиза", details: parsedMeta.error.flatten() });
      }

      const { platform, channel, version, versionCode, minSupportedVersion, mandatory, releaseNotes } =
        parsedMeta.data;

      const safeFileName = sanitizeReleaseFileName(rawFilename);
      if (!isAllowedExtensionForPlatform(platform, safeFileName)) {
        return reply.code(400).send({
          error: `Неподходящее расширение файла (${path.extname(safeFileName) || "без расширения"}) для платформы ${platform}`,
        });
      }

      const contentType = detectReleaseContentType(safeFileName);
      const s3Key = `releases/${channel}/${platform}/${version}/${safeFileName}`;

      await uploadStreamToS3({
        key: s3Key,
        body: fs.createReadStream(tmpPath),
        contentLength: sizeBytes,
        contentType,
      });

      const [existing] = await db
        .select()
        .from(clientReleases)
        .where(
          and(
            eq(clientReleases.platform, platform),
            eq(clientReleases.channel, channel),
            eq(clientReleases.version, version),
          ),
        )
        .limit(1);

      let savedRow: typeof clientReleases.$inferSelect;
      if (existing) {
        const [updated] = await db
          .update(clientReleases)
          .set({
            versionCode,
            minSupportedVersion,
            mandatory,
            releaseNotes,
            fileName: safeFileName,
            s3Key,
            sizeBytes,
            sha256,
            sha512Base64,
            contentType,
            isActive: true,
            publishedById: auth.sub,
            createdAt: new Date(),
          })
          .where(eq(clientReleases.id, existing.id))
          .returning();
        savedRow = updated!;
        if (existing.s3Key && existing.s3Key !== s3Key) {
          await deleteObjectFromS3(existing.s3Key).catch(() => {});
        }
      } else {
        const [inserted] = await db
          .insert(clientReleases)
          .values({
            platform,
            channel,
            version,
            versionCode,
            minSupportedVersion,
            mandatory,
            releaseNotes,
            fileName: safeFileName,
            s3Key,
            sizeBytes,
            sha256,
            sha512Base64,
            contentType,
            isActive: true,
            publishedById: auth.sub,
          })
          .returning();
        savedRow = inserted!;
      }

      await recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "admin.release_published",
        targetType: "client_release",
        targetId: savedRow.id,
        summary: `Опубликован релиз ${platform} v${version} (${channel})`,
        metadata: {
          platform,
          channel,
          version,
          versionCode,
          mandatory,
          fileName: safeFileName,
          sizeBytes,
          sha256,
        },
        ipAddress: request.ip,
      });

      return reply.code(201).send({
        release: toClientReleaseDto(savedRow, auth.displayName),
      });
    } catch (err) {
      if (isFileTooLargeError(err)) {
        return reply.code(413).send({
          error: `Файл превышает максимальный размер ${Math.round(MAX_RELEASE_BYTES / (1024 * 1024))} МБ`,
        });
      }
      throw err;
    } finally {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
    }
  });

  app.patch<{ Params: { id: string } }>("/api/v1/admin/releases/:id", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Некорректный ID релиза" });
    }

    const parsed = updateClientReleaseSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const updates: Partial<typeof clientReleases.$inferInsert> = {};
    if (parsed.data.isActive !== undefined) updates.isActive = parsed.data.isActive;
    if (parsed.data.mandatory !== undefined) updates.mandatory = parsed.data.mandatory;
    if (parsed.data.minSupportedVersion !== undefined) {
      updates.minSupportedVersion = parsed.data.minSupportedVersion;
    }
    if (parsed.data.releaseNotes !== undefined) updates.releaseNotes = parsed.data.releaseNotes;

    if (Object.keys(updates).length === 0) {
      return reply.code(400).send({ error: "Нет полей для обновления" });
    }

    const [updated] = await db
      .update(clientReleases)
      .set(updates)
      .where(eq(clientReleases.id, request.params.id))
      .returning();

    if (!updated) {
      return reply.code(404).send({ error: "Релиз не найден" });
    }

    let publisherName: string | null = null;
    if (updated.publishedById) {
      const [pub] = await db
        .select({ displayName: users.displayName })
        .from(users)
        .where(eq(users.id, updated.publishedById))
        .limit(1);
      publisherName = pub?.displayName ?? null;
    }

    await recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.release_updated",
      targetType: "client_release",
      targetId: updated.id,
      summary: `Обновлён релиз ${updated.platform} v${updated.version} (активен: ${updated.isActive ? "да" : "нет"})`,
      metadata: updates,
      ipAddress: request.ip,
    });

    return reply.send({ release: toClientReleaseDto(updated, publisherName) });
  });

  app.delete<{ Params: { id: string } }>("/api/v1/admin/releases/:id", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Некорректный ID релиза" });
    }

    const [deleted] = await db
      .delete(clientReleases)
      .where(eq(clientReleases.id, request.params.id))
      .returning();

    if (!deleted) {
      return reply.code(404).send({ error: "Релиз не найден" });
    }

    await deleteObjectFromS3(deleted.s3Key).catch(() => {});

    await recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.release_deleted",
      targetType: "client_release",
      targetId: deleted.id,
      summary: `Удалён релиз ${deleted.platform} v${deleted.version} (${deleted.fileName})`,
      metadata: {
        platform: deleted.platform,
        channel: deleted.channel,
        version: deleted.version,
        fileName: deleted.fileName,
      },
      ipAddress: request.ip,
    });

    return reply.send({ ok: true });
  });
}