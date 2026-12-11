import type { Socket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "@lsm/shared";
import { attachSocketLifecycleRecovery, createResilientSocket } from "./callResilience";

export type SharedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export type SharedJoinEvent = "conversation:join" | "meeting:join_host" | "call:join";
export type SharedLeaveEvent = "conversation:leave" | "meeting:leave_host" | "call:leave";

interface RoomSubscription {
  joinEvent: SharedJoinEvent;
  leaveEvent: SharedLeaveEvent;
  roomId: string;
  count: number;
}

interface PoolEntry {
  token: string;
  socket: SharedSocket;
  refCount: number;
  disposeTimer: number | null;
  detachLifecycle: () => void;
  onConnect: () => void;
  activeRooms: Map<string, RoomSubscription>;
}

const GRACE_PERIOD_MS = 2000;
const socketPool = new Map<string, PoolEntry>();
const entryBySocket = new WeakMap<SharedSocket, PoolEntry>();

function emitRoomEvent(
  socket: SharedSocket,
  event: SharedJoinEvent | SharedLeaveEvent,
  roomId: string,
): void {
  switch (event) {
    case "conversation:join":
      socket.emit("conversation:join", roomId);
      break;
    case "conversation:leave":
      socket.emit("conversation:leave", roomId);
      break;
    case "meeting:join_host":
      socket.emit("meeting:join_host", roomId);
      break;
    case "meeting:leave_host":
      socket.emit("meeting:leave_host", roomId);
      break;
    case "call:join":
      socket.emit("call:join", roomId);
      break;
    case "call:leave":
      socket.emit("call:leave", roomId);
      break;
  }
}

/**
 * Acquires a ref-counted Socket.IO connection keyed by auth token.
 * Released sockets remain pooled for 2000ms before disconnecting so chat
 * switches and panel toggles reuse the live connection cleanly.
 */
export function acquireSharedSocket(token: string): {
  socket: SharedSocket;
  release: () => void;
} {
  let entry = socketPool.get(token);

  if (entry) {
    if (entry.disposeTimer !== null) {
      window.clearTimeout(entry.disposeTimer);
      entry.disposeTimer = null;
    }
    entry.refCount += 1;
    if (
      !entry.socket.connected &&
      !entry.socket.active &&
      entry.socket.io.opts.reconnection !== false
    ) {
      try {
        entry.socket.connect();
      } catch {
        // ignore transient connect errors
      }
    }
  } else {
    const socket = createResilientSocket({ token });
    const activeRooms = new Map<string, RoomSubscription>();

    const onConnect = () => {
      for (const room of activeRooms.values()) {
        if (room.count > 0) {
          emitRoomEvent(socket, room.joinEvent, room.roomId);
        }
      }
    };

    socket.on("connect", onConnect);
    const detachLifecycle = attachSocketLifecycleRecovery(socket);

    entry = {
      token,
      socket,
      refCount: 1,
      disposeTimer: null,
      detachLifecycle,
      onConnect,
      activeRooms,
    };
    socketPool.set(token, entry);
    entryBySocket.set(socket, entry);
  }

  let released = false;
  const capturedEntry = entry;

  const release = () => {
    if (released) return;
    released = true;

    capturedEntry.refCount = Math.max(0, capturedEntry.refCount - 1);
    if (capturedEntry.refCount > 0) return;

    if (capturedEntry.disposeTimer !== null) {
      window.clearTimeout(capturedEntry.disposeTimer);
    }

    capturedEntry.disposeTimer = window.setTimeout(() => {
      const current = socketPool.get(capturedEntry.token);
      if (!current || current !== capturedEntry || current.refCount > 0) return;
      socketPool.delete(capturedEntry.token);
      current.disposeTimer = null;
      current.socket.off("connect", current.onConnect);
      current.detachLifecycle();
      current.activeRooms.clear();
      current.socket.disconnect();
    }, GRACE_PERIOD_MS);
  };

  return { socket: capturedEntry.socket, release };
}

/**
 * Ref-counts room join/leave emissions on a shared socket so unmounting one
 * consumer (e.g. closing the in-call ChatPanel) never removes another active
 * consumer (e.g. MeetingRoom) from the same Socket.IO room.
 */
export function retainSharedRoom(
  socket: SharedSocket,
  joinEvent: SharedJoinEvent,
  leaveEvent: SharedLeaveEvent,
  roomId: string,
): () => void {
  if (!roomId) return () => {};

  const entry = entryBySocket.get(socket);
  if (!entry) {
    const onConnect = () => emitRoomEvent(socket, joinEvent, roomId);
    socket.on("connect", onConnect);
    if (socket.connected) {
      emitRoomEvent(socket, joinEvent, roomId);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      socket.off("connect", onConnect);
      if (socket.connected) {
        emitRoomEvent(socket, leaveEvent, roomId);
      }
    };
  }

  const key = `${joinEvent}:${roomId}`;
  let sub = entry.activeRooms.get(key);
  if (sub) {
    sub.count += 1;
  } else {
    sub = { joinEvent, leaveEvent, roomId, count: 1 };
    entry.activeRooms.set(key, sub);
    if (socket.connected) {
      emitRoomEvent(socket, joinEvent, roomId);
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = entry.activeRooms.get(key);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      entry.activeRooms.delete(key);
      if (socket.connected) {
        emitRoomEvent(socket, leaveEvent, roomId);
      }
    }
  };
}
