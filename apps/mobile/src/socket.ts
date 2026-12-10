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

export function connectMobileSocket(serverUrl: string, token: string): Socket {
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
    const msg = err?.message ?? "";
    if (msg === "Invalid token" || msg === "Unauthorized") {
      socket.io.opts.reconnection = false;
      socket.disconnect();
    }
  });

  return socket;
}
