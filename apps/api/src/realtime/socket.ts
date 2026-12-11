import { createHash, timingSafeEqual } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { and, eq } from "drizzle-orm";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "@lsm/shared";
import { db } from "../db/index.js";
import { callInvites, callSessions, conversationMembers, lobbyRequests, meetingParticipants } from "../db/schema.js";
import { env } from "../env.js";
import { assertConversationAccess } from "../routes/messenger.js";
import { verifyAuthToken, type AnyAuthToken } from "../services/auth.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AppSocketServer = Server<ClientToServerEvents, ServerToClientEvents>;

type SocketAuth = AnyAuthToken | { kind: "lobby"; requestId: string };

let ioInstance: AppSocketServer | null = null;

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
        } catch {
          // ignore invalid/transient db errors
        }
      });

      socket.on("call:leave", (callSessionId) => {
        if (typeof callSessionId !== "string") return;
        void socket.leave(`call:${callSessionId}`);
        void socket.leave(`meeting:${callSessionId}`);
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
      void socket.leave(`conversation:${conversationId}`);
    });
  });

  ioInstance = io;
  return io;
}

export function getSocketServer(): AppSocketServer | null {
  return ioInstance;
}
