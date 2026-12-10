import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { count, eq, sql } from "drizzle-orm";
import { loginSchema, registerSchema, type PublicUser } from "@lsm/shared";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { env } from "../env.js";
import { recordAuditLog } from "../services/audit.js";
import {
  extractBearerToken,
  hashPassword,
  signUserToken,
  verifyAuthToken,
  verifyPassword,
  type UserTokenPayload,
} from "../services/auth.js";

function toPublicUser(row: typeof users.$inferSelect): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    role: row.role,
    authProvider: row.authProvider,
    tags: Array.isArray(row.tags) ? row.tags : [],
  };
}

export async function requireUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<UserTokenPayload | null> {
  const token = extractBearerToken(request.headers.authorization);
  if (!token) {
    await reply.code(401).send({ error: "Unauthorized" });
    return null;
  }
  const auth = await verifyAuthToken(token);
  if (!auth || auth.kind !== "user") {
    await reply.code(401).send({ error: "Invalid user token" });
    return null;
  }
  return auth;
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/auth/providers", async () => {
    return {
      local: true,
      oidc: env.OIDC_ENABLED,
    };
  });

  app.get("/api/v1/auth/oidc/login", async (_request, reply) => {
    if (!env.OIDC_ENABLED || !env.OIDC_ISSUER_URL || !env.OIDC_CLIENT_ID) {
      return reply.code(501).send({
        error: "OIDC SSO is not configured yet. Set OIDC_ENABLED=true and OIDC_* env variables.",
      });
    }
    return reply.code(501).send({
      error: "OIDC authorization redirect will be enabled once corporate IdP metadata is linked.",
    });
  });

  app.post("/api/v1/auth/register", async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const email = parsed.data.email.toLowerCase();
    const passwordHash = await hashPassword(parsed.data.password);

    let created: typeof users.$inferSelect | undefined;
    try {
      created = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(742091823)`);
        const existing = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
        if (existing.length > 0) {
          return undefined;
        }
        const [totalRow] = await tx.select({ total: count() }).from(users);
        const isFirstUser = (totalRow?.total ?? 0) === 0;
        const [inserted] = await tx
          .insert(users)
          .values({
            email,
            passwordHash,
            displayName: parsed.data.displayName,
            role: isFirstUser ? "admin" : "employee",
            authProvider: "local",
          })
          .returning();
        return inserted;
      });
    } catch (err: unknown) {
      const pgCode =
        (err as { code?: string; cause?: { code?: string } })?.code ??
        (err as { cause?: { code?: string } })?.cause?.code;
      if (pgCode === "23505") {
        return reply.code(409).send({ error: "Пользователь с таким email уже существует" });
      }
      throw err;
    }

    if (!created) {
      return reply.code(409).send({ error: "Пользователь с таким email уже существует" });
    }

    const token = await signUserToken({
      id: created.id,
      role: created.role,
      displayName: created.displayName,
    });

    void recordAuditLog({
      actorId: created.id,
      actorName: created.displayName,
      actorRole: created.role,
      action: "auth.register",
      targetType: "user",
      targetId: created.id,
      summary: `Регистрация пользователя ${created.displayName} (${created.email ?? "без email"}) с ролью ${created.role}`,
      ipAddress: request.ip,
    });

    return reply.code(201).send({
      token,
      user: toPublicUser(created),
    });
  });

  app.post("/api/v1/auth/login", async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const email = parsed.data.email.toLowerCase();
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user || !user.passwordHash) {
      void recordAuditLog({
        actorName: email,
        actorRole: "anonymous",
        action: "auth.login_failed",
        targetType: "user",
        summary: `Неудачная попытка входа для ${email} (пользователь не найден)`,
        ipAddress: request.ip,
      });
      return reply.code(401).send({ error: "Неверный email или пароль" });
    }

    if (user.isBlocked) {
      void recordAuditLog({
        actorId: user.id,
        actorName: user.displayName,
        actorRole: user.role,
        action: "auth.login_blocked",
        targetType: "user",
        targetId: user.id,
        summary: `Попытка входа заблокированного пользователя ${user.displayName}`,
        metadata: { reason: user.blockedReason ?? null },
        ipAddress: request.ip,
      });
      return reply.code(403).send({
        error: user.blockedReason
          ? `Учетная запись заблокирована администратором: ${user.blockedReason}`
          : "Учетная запись заблокирована администратором",
      });
    }

    const valid = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!valid) {
      void recordAuditLog({
        actorId: user.id,
        actorName: user.displayName,
        actorRole: user.role,
        action: "auth.login_failed",
        targetType: "user",
        targetId: user.id,
        summary: `Неудачная попытка входа для ${user.displayName} (неверный пароль)`,
        ipAddress: request.ip,
      });
      return reply.code(401).send({ error: "Неверный email или пароль" });
    }

    const token = await signUserToken({
      id: user.id,
      role: user.role,
      displayName: user.displayName,
    });

    void recordAuditLog({
      actorId: user.id,
      actorName: user.displayName,
      actorRole: user.role,
      action: "auth.login_success",
      targetType: "user",
      targetId: user.id,
      summary: `Успешный вход пользователя ${user.displayName}`,
      ipAddress: request.ip,
    });

    return reply.send({
      token,
      user: toPublicUser(user),
    });
  });

  app.get("/api/v1/auth/me", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const [user] = await db.select().from(users).where(eq(users.id, auth.sub)).limit(1);
    if (!user) {
      return reply.code(404).send({ error: "User not found" });
    }

    return reply.send({ user: toPublicUser(user) });
  });
}
