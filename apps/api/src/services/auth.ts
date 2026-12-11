import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { SignJWT, jwtVerify } from "jose";
import type { AgentCapability, UserRole } from "@lsm/shared";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { env } from "../env.js";

const scrypt = promisify(scryptCb);
const jwtKey = new TextEncoder().encode(env.JWT_SECRET);

interface CachedUserAuthState {
  role: UserRole;
  displayName: string;
  isBlocked: boolean;
  expiresAt: number;
}

const USER_AUTH_CACHE_TTL_MS = 5_000;
const USER_AUTH_CACHE_MAX_SIZE = 2_000;
const USER_AUTH_CACHE_CLEANUP_INTERVAL_MS = 30_000;

const userAuthStateCache = new Map<string, CachedUserAuthState>();

function pruneUserAuthStateCache(now = Date.now()): void {
  for (const [key, entry] of userAuthStateCache) {
    if (entry.expiresAt <= now) {
      userAuthStateCache.delete(key);
    }
  }
  while (userAuthStateCache.size > USER_AUTH_CACHE_MAX_SIZE) {
    const oldestKey = userAuthStateCache.keys().next().value;
    if (!oldestKey) break;
    userAuthStateCache.delete(oldestKey);
  }
}

const authCacheCleanupTimer = setInterval(() => {
  pruneUserAuthStateCache();
}, USER_AUTH_CACHE_CLEANUP_INTERVAL_MS);
authCacheCleanupTimer.unref?.();

export function invalidateUserAuthCache(userId?: string): void {
  if (userId) {
    userAuthStateCache.delete(userId);
  } else {
    userAuthStateCache.clear();
  }
}

async function resolveUserAuthState(userId: string): Promise<CachedUserAuthState | null> {
  const now = Date.now();
  const cached = userAuthStateCache.get(userId);
  if (cached) {
    if (cached.expiresAt > now) {
      return cached;
    }
    userAuthStateCache.delete(userId);
  }

  const [row] = await db
    .select({
      role: users.role,
      displayName: users.displayName,
      isBlocked: users.isBlocked,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!row) {
    userAuthStateCache.delete(userId);
    return null;
  }

  const state: CachedUserAuthState = {
    role: row.role,
    displayName: row.displayName,
    isBlocked: row.isBlocked,
    expiresAt: now + USER_AUTH_CACHE_TTL_MS,
  };
  userAuthStateCache.delete(userId);
  userAuthStateCache.set(userId, state);
  if (userAuthStateCache.size > USER_AUTH_CACHE_MAX_SIZE) {
    pruneUserAuthStateCache(now);
  }
  return state;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const [salt, hexKey] = storedHash.split(":");
  if (!salt || !hexKey) return false;
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  const keyBuf = Buffer.from(hexKey, "hex");
  if (derived.length !== keyBuf.length) return false;
  return timingSafeEqual(derived, keyBuf);
}

export interface UserTokenPayload {
  kind: "user";
  sub: string;
  role: UserRole;
  displayName: string;
}

export interface GuestTokenPayload {
  kind: "guest";
  sub: string;
  displayName: string;
  meetingId: string;
  conversationId: string;
}

export interface ConnectorTokenPayload {
  kind: "connector";
  sub: string;
  sessionId: string;
  agentId: string;
  agentName: string;
  conversationId: string;
  capabilities: AgentCapability[];
  scope?: "meeting" | "chat_mention";
}

export type AnyAuthToken = UserTokenPayload | GuestTokenPayload | ConnectorTokenPayload;

export async function signUserToken(user: {
  id: string;
  role: UserRole;
  displayName: string;
}): Promise<string> {
  return new SignJWT({
    kind: "user",
    role: user.role,
    displayName: user.displayName,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(jwtKey);
}

export async function signGuestToken(input: {
  identity: string;
  displayName: string;
  meetingId: string;
  conversationId: string;
}): Promise<string> {
  return new SignJWT({
    kind: "guest",
    displayName: input.displayName,
    meetingId: input.meetingId,
    conversationId: input.conversationId,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(input.identity)
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(jwtKey);
}

export async function signConnectorToken(input: {
  sessionId: string;
  agentId: string;
  agentName: string;
  conversationId: string;
  capabilities: AgentCapability[];
  scope?: "meeting" | "chat_mention";
  ttl?: string;
}): Promise<string> {
  return new SignJWT({
    kind: "connector",
    sessionId: input.sessionId,
    agentId: input.agentId,
    agentName: input.agentName,
    conversationId: input.conversationId,
    capabilities: input.capabilities,
    scope: input.scope ?? "meeting",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(`agent:${input.agentId}`)
    .setIssuedAt()
    .setExpirationTime(input.ttl ?? "4h")
    .sign(jwtKey);
}

export interface RecordingDownloadTokenPayload {
  kind: "recording_download";
  sub: string;
  recordingId: string;
  agentId: string;
}

export async function signRecordingDownloadToken(input: {
  recordingId: string;
  agentId: string;
  ttlSeconds?: number;
}): Promise<{ token: string; expiresAt: string }> {
  const ttlSeconds = input.ttlSeconds ?? 6 * 60 * 60;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const token = await new SignJWT({
    kind: "recording_download",
    recordingId: input.recordingId,
    agentId: input.agentId,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(`agent:${input.agentId}`)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(jwtKey);
  return { token, expiresAt };
}

export async function verifyRecordingDownloadToken(
  token: string,
): Promise<RecordingDownloadTokenPayload | null> {
  try {
    const { payload } = await jwtVerify(token, jwtKey);
    if (
      payload.kind !== "recording_download" ||
      typeof payload.sub !== "string" ||
      typeof payload.recordingId !== "string" ||
      typeof payload.agentId !== "string"
    ) {
      return null;
    }
    return {
      kind: "recording_download",
      sub: payload.sub,
      recordingId: payload.recordingId,
      agentId: payload.agentId,
    };
  } catch {
    return null;
  }
}

export async function verifyAuthToken(token: string): Promise<AnyAuthToken | null> {
  try {
    const { payload } = await jwtVerify(token, jwtKey);
    if (!payload.sub || typeof payload.kind !== "string") return null;

    if (payload.kind === "user") {
      const liveState = await resolveUserAuthState(payload.sub);
      if (!liveState || liveState.isBlocked) {
        return null;
      }
      return {
        kind: "user",
        sub: payload.sub,
        role: liveState.role,
        displayName: liveState.displayName,
      };
    }

    if (payload.kind === "guest") {
      return {
        kind: "guest",
        sub: payload.sub,
        displayName: String(payload.displayName ?? "Guest"),
        meetingId: String(payload.meetingId ?? ""),
        conversationId: String(payload.conversationId ?? ""),
      };
    }

    if (payload.kind === "connector") {
      return {
        kind: "connector",
        sub: payload.sub,
        sessionId: String(payload.sessionId ?? ""),
        agentId: String(payload.agentId ?? ""),
        agentName: String(payload.agentName ?? "AI Agent"),
        conversationId: String(payload.conversationId ?? ""),
        capabilities: (payload.capabilities as AgentCapability[]) ?? [],
        scope: payload.scope === "chat_mention" ? "chat_mention" : "meeting",
      };
    }

    return null;
  } catch {
    return null;
  }
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const [scheme, token] = authHeader.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}
