import { io, type Socket } from "socket.io-client";

const roomRefCounts = new WeakMap<Socket, Map<string, number>>();

function getRoomMap(socket: Socket): Map<string, number> {
  let map = roomRefCounts.get(socket);
  if (!map) {
    map = new Map<string, number>();
    roomRefCounts.set(socket, map);
  }
  return map;
}

export function joinMobileConversationRoom(socket: Socket, conversationId: string): () => void {
  const map = getRoomMap(socket);
  const prev = map.get(conversationId) ?? 0;
  map.set(conversationId, prev + 1);
  if (prev === 0 && socket.connected) {
    socket.emit("conversation:join", conversationId);
  }

  return () => {
    const current = map.get(conversationId) ?? 0;
    if (current <= 1) {
      map.delete(conversationId);
      if (socket.connected) {
        socket.emit("conversation:leave", conversationId);
      }
    } else {
      map.set(conversationId, current - 1);
    }
  };
}

export interface ConnectMobileSocketOptions {
  onAuthError?: (error: Error) => void;
}

export function isSocketAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return msg === "Invalid token" || msg === "Unauthorized" || msg === "Invalid lobby token";
}

export function connectMobileSocket(
  serverUrl: string,
  token: string,
  options?: ConnectMobileSocketOptions,
): Socket {
  const baseUrl = serverUrl.replace(/\/+$/, "");
  const socket = io(baseUrl, {
    auth: { token },
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1500,
    reconnectionDelayMax: 10000,
    randomizationFactor: 0.4,
    timeout: 15000,
  });

  let authErrorNotified = false;

  // Re-join all active ref-counted conversation rooms on every reconnect
  socket.on("connect", () => {
    const map = roomRefCounts.get(socket);
    if (!map) return;
    for (const [conversationId, count] of map.entries()) {
      if (count > 0) {
        socket.emit("conversation:join", conversationId);
      }
    }
  });

  socket.on("connect_error", (err) => {
    if (isSocketAuthError(err)) {
      socket.io.opts.reconnection = false;
      socket.disconnect();
      if (!authErrorNotified) {
        authErrorNotified = true;
        options?.onAuthError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });

  return socket;
}
