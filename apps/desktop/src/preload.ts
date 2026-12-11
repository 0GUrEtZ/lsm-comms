import { contextBridge, ipcRenderer } from "electron";

declare const __APP_VERSION__: string;

export interface LsmDesktopInfo {
  version: string;
  platform: string;
  serverUrl: string;
}

contextBridge.exposeInMainWorld("lsmDesktop", {
  isDesktop: true as const,
  platform: process.platform,
  version: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.1.0",

  getInfo: (): Promise<LsmDesktopInfo> => ipcRenderer.invoke("desktop:get-info"),

  setUnreadCount: (count: number): void => {
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    ipcRenderer.send("desktop:set-unread-count", safeCount);
  },

  notifyIncomingCall: (payload: {
    callId: string;
    callerName: string;
    withVideo: boolean;
    callKind?: "direct_call" | "meeting";
    conversationTitle?: string;
  }): void => {
    ipcRenderer.send("desktop:notify-incoming-call", payload);
  },

  notifyMessage: (payload: {
    title: string;
    body: string;
    conversationId: string;
  }): void => {
    ipcRenderer.send("desktop:notify-message", payload);
  },

  openServerSettings: (): void => {
    ipcRenderer.send("desktop:open-server-settings");
  },

  checkForUpdates: (): Promise<unknown> => ipcRenderer.invoke("desktop:check-updates"),

  openUpdater: (): void => {
    ipcRenderer.send("desktop:open-updater");
  },

  setCallActive: (active: boolean): void => {
    ipcRenderer.send("desktop:set-call-active", Boolean(active));
  },

  setTheme: (theme: "dark" | "light"): void => {
    const safeTheme = theme === "light" ? "light" : "dark";
    ipcRenderer.send("desktop:set-theme", safeTheme);
  },

  dismissIncomingCall: (): void => {
    ipcRenderer.send("desktop:dismiss-incoming-call");
  },

  onOpenConversation: (callback: (conversationId: string) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, conversationId: string) => {
      if (typeof conversationId === "string" && conversationId.length > 0) {
        callback(conversationId);
      }
    };
    ipcRenderer.on("desktop:open-conversation", listener);
    return () => {
      ipcRenderer.removeListener("desktop:open-conversation", listener);
    };
  },

  onSystemResumed: (callback: () => void): (() => void) => {
    if (typeof callback !== "function") {
      return () => {};
    }
    const listener = () => {
      callback();
    };
    ipcRenderer.on("desktop:system-resumed", listener);
    return () => {
      ipcRenderer.removeListener("desktop:system-resumed", listener);
    };
  },
});
