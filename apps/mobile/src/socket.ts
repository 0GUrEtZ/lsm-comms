import { io, type Socket } from "socket.io-client";

export function connectMobileSocket(serverUrl: string, token: string): Socket {
  const baseUrl = serverUrl.replace(/\/+$/, "");
  return io(baseUrl, {
    auth: { token },
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1500,
    reconnectionDelayMax: 10000,
  });
}
