import { createHash, timingSafeEqual } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { and, eq, inArray } from "drizzle-orm";
import { Server } from "socket.io";
import type {
  ClientToServerEvents,
  PresenceStatus,
  ServerToClientEvents,
  UserPresenceDTO,
  UserRole,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  callInvites,
  callSessions,
  conversationMembers,
  lobbyRequests,
  meetingParticipants,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { assertConversationAccess } from "../routes/messenger.js";
import { verifyAuthToken, type AnyAuthToken } from "../services/auth.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPING_THROTTLE_MS = 1_500;
const TYPING_CACHE_TTL_MS = 10_000;

export type AppSocketServer = Server<ClientToServerEvents, ServerToClientEvents>;

type SocketAuth = AnyAuthToken | { kind: "lobby"; requestId: string };

let ioInstance: AppSocketServer | null = null;

// Realtime presence state
const userSockets = new Map<string, Set<string>>();
const userRoles = new Map<string, UserRole>();
const userLastSeen = new Map<string, string>();
// userId -> Map<callSessionId, Set<socketId>>
const userCallSockets = new Map<string, Map<string, Set<string>>>();
// socketId -> Set<callSessionId>
const socketCalls = new Map<string, Set<string>>();

// Typing throttle & active rooms per socket
const typingThrottle = new Map<string, number>();
const socketTypingConvs = new Map<string, Set<string>>();

const typingPruneTimer = setInterval(() => {
  const cutoff = Date.now() - TYPING_CACHE_TTL_MS;
  for (const [key, ts] of typingThrottle) {
    if (ts < cutoff) {
      typingThrottle.delete(key);
    }
  }
}, 30_000);
typingPruneTimer.unref?.();

export function getUserPresence(userId: string): UserPresenceDTO {
  const activeSockets = userSockets.get(userId);
  if (!activeSockets || activeSockets.size === 0) {
    return {
      userId,
      status: "offline",
      lastSeenAt: userLastSeen.get(userId) ?? null,
    };
  }
  const calls = userCallSockets.get(userId);
  const status: PresenceStatus = calls && calls.size > 0 ? "in_call" : "online";
  return {
    userId,
    status,
    lastSeenAt: null,
  };
}

export function getUsersPresenceList(userIds: string[]): UserPresenceDTO[] {
  return userIds.map((userId) => getUserPresence(userId));
}

async function emitPresenceUpdate(userId: string, knownRole?: UserRole): Promise<void> {
  const io = ioInstance;
  if (!io) return;

  const dto = getUserPresence(userId);
  const role = knownRole ?? userRoles.get(userId);

  try {
    if (role === "guest") {
      const convRows = await db
        .select({ conversationId: conversationMembers.conversationId })
        .from(conversationMembers)
        .where(eq(conversationMembers.userId, userId));
      const convIds = convRows.map((r) => r.conversationId);
      const targetRooms = new Set<string>([`user:${userId}`]);
      if (convIds.length > 0) {
        const peerRows = await db
          .select({ userId: conversationMembers.userId })
          .from(conversationMembers)
          .where(inArray(conversationMembers.conversationId, convIds));
        for (const peer of peerRows) {
          targetRooms.add(`user:${peer.userId}`);
        }
      }
      for (const room of targetRooms) {
        io.to(room).emit("presence:update", dto);
      }
      return;
    }

    // Employees / admins: broadcast to internal "employees" room + self + any guest conversation peers
    io.to("employees").to(`user:${userId}`).emit("presence:update", dto);

    const convRows = await db
      .select({ conversationId: conversationMembers.conversationId })
      .from(conversationMembers)
      .where(eq(conversationMembers.userId, userId));
    const convIds = convRows.map((r) => r.conversationId);
    if (convIds.length > 0) {
      const guestPeers = await db
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .innerJoin(users, eq(conversationMembers.userId, users.id))
        .where(
          and(
            inArray(conversationMembers.conversationId, convIds),
            eq(users.role, "guest"),
          ),
        );
      for (const peer of guestPeers) {
        io.to(`user:${peer.userId}`).emit("presence:update", dto);
      }
    }
  } catch {
    // Ignore transient DB failures during disconnect/presence broadcast
  }
}

function addUserCallSocket(userId: string, callSessionId: string, socketId: string): boolean {
  const prevStatus = getUserPresence(userId).status;
  let calls = userCallSockets.get(userId);
  if (!calls) {
    calls = new Map();
    userCallSockets.set(userId, calls);
  }
  let sockets = calls.get(callSessionId);
  if (!sockets) {
    sockets = new Set();
    calls.set(callSessionId, sockets);
  }
  sockets.add(socketId);

  let sockCalls = socketCalls.get(socketId);
  if (!sockCalls) {
    sockCalls = new Set();
    socketCalls.set(socketId, sockCalls);
  }
  sockCalls.add(callSessionId);

  const nextStatus = getUserPresence(userId).status;
  return prevStatus !== nextStatus;
}

function removeUserCallSocket(userId: string, callSessionId: string, socketId: string): boolean {
  const prevStatus = getUserPresence(userId).status;
  const calls = userCallSockets.get(userId);
  if (calls) {
    const sockets = calls.get(callSessionId);
    if (sockets) {
      sockets.delete(socketId);
      if (sockets.size === 0) {
        calls.delete(callSessionId);
      }
    }
    if (calls.size === 0) {
      userCallSockets.delete(userId);
    }
  }
  const sockCalls = socketCalls.get(socketId);
  if (sockCalls) {
    sockCalls.delete(callSessionId);
    if (sockCalls.size === 0) {
      socketCalls.delete(socketId);
    }
  }
  const nextStatus = getUserPresence(userId).status;
  return prevStatus !== nextStatus;
}

export function clearCallPresence(callSessionId: string): void {
  const affectedUsers: string[] = [];
  for (const [userId, calls] of userCallSockets) {
    if (!calls.has(callSessionId)) continue;
    const prevStatus = getUserPresence(userId).status;
    const removedSockets = calls.get(callSessionId);
    calls.delete(callSessionId);
    if (calls.size === 0) {
      userCallSockets.delete(userId);
    }
    if (removedSockets) {
      for (const sid of removedSockets) {
        const sc = socketCalls.get(sid);
        if (sc) {
          sc.delete(callSessionId);
          if (sc.size === 0) socketCalls.delete(sid);
        }
      }
    }
    if (getUserPresence(userId).status !== prevStatus) {
      affectedUsers.push(userId);
    }
  }
  for (const uid of affectedUsers) {
    void emitPresenceUpdate(uid);
  }
}

function extractConversationIdPayload(payload: unknown): string | null {
  let raw: string | null = null;
  if (typeof payload === "string") {
    raw = payload;
  } else if (
    payload &&
    typeof payload === "object" &&
    "conversationId" in payload &&
    typeof (payload as { conversationId?: unknown }).conversationId === "string"
  ) {
    raw = (payload as { conversationId: string }).conversationId;
  }
  if (!raw || !UUID_RE.test(raw)) return null;
  return raw;
}

async function verifyLobbyWaitingToken(requestId: string, waitingToken: string): Promise<boolean> {
  try {
    const [row] = await db
      .select({ waitingTokenHash: lobbyRequests.waitingTokenHash })
      .from(lobbyRequests)
      .where(eq(lobbyRequests.id, requestId))
      .limit(1);

    if (!row) return false;

    const digest = createHash("sha256").update(waitingToken).digest("hex");
    const a = Buffer.from(digest, "utf8");
    const b = Buffer.from(row.waitingTokenHash, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function attachSocketServer(httpServer: HttpServer): AppSocketServer {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    pingInterval: 15_000,
    pingTimeout: 10_000,
    connectionStateRecovery: {
      maxDisconnectionDuration: 120_000,
    },
    cors: {
      origin: (origin, cb) => {
        if (!origin || origin === env.WEB_URL) {
          cb(null, true);
          return;
        }
        if (process.env.NODE_ENV !== "production") {
          if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/i.test(origin)) {
            cb(null, true);
            return;
          }
        }
        cb(null, false);
      },
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    const token =
      typeof socket.handshake.auth?.token === "string" ? socket.handshake.auth.token : null;

    if (token) {
      const auth = await verifyAuthToken(token);
      if (!auth) {
        return next(new Error("Invalid token"));
      }
      socket.data.auth = auth;
      return next();
    }

    const lobbyRequestId =
      typeof socket.handshake.auth?.lobbyRequestId === "string"
        ? socket.handshake.auth.lobbyRequestId
        : null;
    const waitingToken =
      typeof socket.handshake.auth?.waitingToken === "string"
        ? socket.handshake.auth.waitingToken
        : null;

    if (lobbyRequestId && waitingToken) {
      const valid = await verifyLobbyWaitingToken(lobbyRequestId, waitingToken);
      if (!valid) {
        return next(new Error("Invalid lobby token"));
      }
      socket.data.auth = { kind: "lobby", requestId: lobbyRequestId } satisfies SocketAuth;
      return next();
    }

    return next(new Error("Unauthorized"));
  });

  io.on("connection", (socket) => {
    const auth = socket.data.auth as SocketAuth;

    if (auth.kind === "user") {
      void socket.join(`user:${auth.sub}`);
      if (auth.role !== "guest") {
        void socket.join("employees");
      }

      userRoles.set(auth.sub, auth.role);
      let socketsSet = userSockets.get(auth.sub);
      const wasOffline = !socketsSet || socketsSet.size === 0;
      if (!socketsSet) {
        socketsSet = new Set();
        userSockets.set(auth.sub, socketsSet);
      }
      socketsSet.add(socket.id);
      if (wasOffline) {
        void emitPresenceUpdate(auth.sub, auth.role);
      }

      socket.on("meeting:join_host", async (meetingId) => {
        if (typeof meetingId !== "string" || !UUID_RE.test(meetingId)) return;
        try {
          const [meeting] = await db
            .select({ id: callSessions.id, createdById: callSessions.createdById })
            .from(callSessions)
            .where(and(eq(callSessions.id, meetingId), eq(callSessions.kind, "meeting")))
            .limit(1);
          if (!meeting) return;

          let isHost = auth.role === "admin" || meeting.createdById === auth.sub;
          if (!isHost) {
            const [org] = await db
              .select({ role: meetingParticipants.role })
              .from(meetingParticipants)
              .where(
                and(
                  eq(meetingParticipants.callSessionId, meetingId),
                  eq(meetingParticipants.userId, auth.sub),
                  eq(meetingParticipants.role, "organizer"),
                ),
              )
              .limit(1);
            isHost = Boolean(org);
          }
          if (!isHost) return;
          void socket.join(`meeting-host:${meetingId}`);
        } catch {
          // ignore invalid/transient db errors
        }
      });

      socket.on("meeting:leave_host", (meetingId) => {
        if (typeof meetingId !== "string") return;
        void socket.leave(`meeting-host:${meetingId}`);
      });

      socket.on("call:join", async (callSessionId) => {
        if (typeof callSessionId !== "string" || !UUID_RE.test(callSessionId)) return;
        try {
          const [session] = await db
            .select({
              id: callSessions.id,
              conversationId: callSessions.conversationId,
              createdById: callSessions.createdById,
            })
            .from(callSessions)
            .where(eq(callSessions.id, callSessionId))
            .limit(1);
          if (!session) return;

          let allowed = auth.role === "admin" || session.createdById === auth.sub;
          if (!allowed) {
            const [member] = await db
              .select({ id: conversationMembers.id })
              .from(conversationMembers)
              .where(
                and(
                  eq(conversationMembers.conversationId, session.conversationId),
                  eq(conversationMembers.userId, auth.sub),
                ),
              )
              .limit(1);
            allowed = Boolean(member);
          }
          if (!allowed) {
            const [participant] = await db
              .select({ id: meetingParticipants.id })
              .from(meetingParticipants)
              .where(
                and(
                  eq(meetingParticipants.callSessionId, session.id),
                  eq(meetingParticipants.userId, auth.sub),
                ),
              )
              .limit(1);
            allowed = Boolean(participant);
          }
          if (!allowed) {
            const [invite] = await db
              .select({ id: callInvites.id })
              .from(callInvites)
              .where(
                and(
                  eq(callInvites.callSessionId, session.id),
                  eq(callInvites.inviteeId, auth.sub),
                ),
              )
              .limit(1);
            allowed = Boolean(invite);
          }
          if (!allowed) return;
          void socket.join(`call:${callSessionId}`);
          void socket.join(`meeting:${callSessionId}`);

          if (addUserCallSocket(auth.sub, callSessionId, socket.id)) {
            void emitPresenceUpdate(auth.sub, auth.role);
          }
        } catch {
          // ignore invalid/transient db errors
        }
      });

      socket.on("call:leave", (callSessionId) => {
        if (typeof callSessionId !== "string") return;
        void socket.leave(`call:${callSessionId}`);
        void socket.leave(`meeting:${callSessionId}`);
        if (removeUserCallSocket(auth.sub, callSessionId, socket.id)) {
          void emitPresenceUpdate(auth.sub, auth.role);
        }
      });
    } else if (auth.kind === "guest") {
      void socket.join(`conversation:${auth.conversationId}`);
      if (auth.meetingId) {
        void socket.join(`call:${auth.meetingId}`);
        void socket.join(`meeting:${auth.meetingId}`);
      }
      socket.on("call:join", (callSessionId) => {
        if (typeof callSessionId !== "string" || callSessionId !== auth.meetingId) return;
        void socket.join(`call:${callSessionId}`);
        void socket.join(`meeting:${callSessionId}`);
      });
      socket.on("call:leave", (callSessionId) => {
        if (typeof callSessionId !== "string") return;
        void socket.leave(`call:${callSessionId}`);
        void socket.leave(`meeting:${callSessionId}`);
      });
    } else if (auth.kind === "lobby") {
      void socket.join(`lobby:${auth.requestId}`);

      socket.on("lobby:watch", async (payload) => {
        if (!payload?.requestId || !payload?.waitingToken) return;
        const valid = await verifyLobbyWaitingToken(payload.requestId, payload.waitingToken);
        if (valid) {
          void socket.join(`lobby:${payload.requestId}`);
        }
      });
    }

    socket.on("conversation:join", async (conversationId) => {
      if (auth.kind === "lobby") {
        return;
      }
      if (typeof conversationId !== "string" || !UUID_RE.test(conversationId)) {
        return;
      }
      if (auth.kind === "guest" && auth.conversationId !== conversationId) {
        return;
      }
      if (auth.kind === "connector" && !auth.capabilities.includes("chat_read")) {
        return;
      }
      try {
        const access = await assertConversationAccess(auth, conversationId, "read");
        if (!access.ok) return;
        void socket.join(`conversation:${conversationId}`);
      } catch {
        // ignore unauthorized/invalid join
      }
    });

    socket.on("conversation:leave", (conversationId) => {
      if (typeof conversationId !== "string") return;
      if (auth.kind === "user" || auth.kind === "guest") {
        const activeConvs = socketTypingConvs.get(socket.id);
        if (activeConvs?.has(conversationId)) {
          activeConvs.delete(conversationId);
          typingThrottle.delete(`${auth.sub}:${conversationId}`);
          socket.to(`conversation:${conversationId}`).emit("conversation:typing", {
            conversationId,
            userId: auth.sub,
            displayName: auth.displayName,
            isTyping: false,
          });
        }
      }
      void socket.leave(`conversation:${conversationId}`);
    });

    socket.on("typing:start", async (payload) => {
      if (auth.kind !== "user" && auth.kind !== "guest") return;
      const conversationId = extractConversationIdPayload(payload);
      if (!conversationId) return;
      if (auth.kind === "guest" && auth.conversationId !== conversationId) return;

      const throttleKey = `${auth.sub}:${conversationId}`;
      const now = Date.now();
      const lastEmitted = typingThrottle.get(throttleKey);
      if (lastEmitted !== undefined && now - lastEmitted < TYPING_THROTTLE_MS) {
        return;
      }

      try {
        const access = await assertConversationAccess(auth, conversationId, "post");
        if (!access.ok) return;

        typingThrottle.set(throttleKey, Date.now());
        let activeConvs = socketTypingConvs.get(socket.id);
        if (!activeConvs) {
          activeConvs = new Set();
          socketTypingConvs.set(socket.id, activeConvs);
        }
        activeConvs.add(conversationId);

        socket.to(`conversation:${conversationId}`).emit("conversation:typing", {
          conversationId,
          userId: auth.sub,
          displayName: auth.displayName,
          isTyping: true,
        });
      } catch {
        // ignore invalid/transient db errors
      }
    });

    socket.on("typing:stop", async (payload) => {
      if (auth.kind !== "user" && auth.kind !== "guest") return;
      const conversationId = extractConversationIdPayload(payload);
      if (!conversationId) return;
      if (auth.kind === "guest" && auth.conversationId !== conversationId) return;

      const throttleKey = `${auth.sub}:${conversationId}`;
      typingThrottle.delete(throttleKey);
      const activeConvs = socketTypingConvs.get(socket.id);
      const wasActive = activeConvs?.delete(conversationId) ?? false;

      try {
        if (!wasActive) {
          const access = await assertConversationAccess(auth, conversationId, "post");
          if (!access.ok) return;
        }

        socket.to(`conversation:${conversationId}`).emit("conversation:typing", {
          conversationId,
          userId: auth.sub,
          displayName: auth.displayName,
          isTyping: false,
        });
      } catch {
        // ignore invalid/transient db errors
      }
    });

    socket.on("disconnect", () => {
      if (auth.kind === "user" || auth.kind === "guest") {
        const activeConvs = socketTypingConvs.get(socket.id);
        if (activeConvs) {
          for (const conversationId of activeConvs) {
            typingThrottle.delete(`${auth.sub}:${conversationId}`);
            socket.to(`conversation:${conversationId}`).emit("conversation:typing", {
              conversationId,
              userId: auth.sub,
              displayName: auth.displayName,
              isTyping: false,
            });
          }
          socketTypingConvs.delete(socket.id);
        }
      }

      if (auth.kind === "user") {
        let presenceChanged = false;
        const callsForSocket = socketCalls.get(socket.id);
        if (callsForSocket) {
          for (const callSessionId of Array.from(callsForSocket)) {
            if (removeUserCallSocket(auth.sub, callSessionId, socket.id)) {
              presenceChanged = true;
            }
          }
          socketCalls.delete(socket.id);
        }

        const socketsSet = userSockets.get(auth.sub);
        if (socketsSet) {
          socketsSet.delete(socket.id);
          if (socketsSet.size === 0) {
            userSockets.delete(auth.sub);
            userLastSeen.set(auth.sub, new Date().toISOString());
            presenceChanged = true;
          }
        }

        if (presenceChanged) {
          void emitPresenceUpdate(auth.sub, auth.role);
        }
      }
    });
  });

  ioInstance = io;
  return io;
}

export function getSocketServer(): AppSocketServer | null {
  return ioInstance;
}
