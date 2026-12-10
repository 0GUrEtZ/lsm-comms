import { contextBridge, ipcRenderer } from "electron";

export interface ConnectState {
  serverUrl: string;
  defaultServerUrl: string;
  version: string;
  platform: string;
  errorMessage: string | null;
  mode: "error" | "settings";
}

contextBridge.exposeInMainWorld("lsmConnect", {
  getState: (): Promise<ConnectState> => ipcRenderer.invoke("desktop:get-connect-state"),
  testServer: (url: string): Promise<{ ok: boolean; normalizedUrl?: string; error?: string }> =>
    ipcRenderer.invoke("desktop:test-server-url", url),
  saveAndConnect: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("desktop:set-server-url", url),
  retryConnect: (): Promise<void> => ipcRenderer.invoke("desktop:retry-connect"),
  closeWindow: (): Promise<void> => ipcRenderer.invoke("desktop:close-connect-window"),
});
