import { contextBridge, ipcRenderer } from "electron";
import type { UpdaterState } from "./updater";

contextBridge.exposeInMainWorld("lsmUpdater", {
  getState: (): Promise<UpdaterState> => ipcRenderer.invoke("desktop:updater-get-state"),
  checkNow: (): Promise<UpdaterState> => ipcRenderer.invoke("desktop:check-updates"),
  download: (): Promise<UpdaterState> => ipcRenderer.invoke("desktop:updater-download"),
  install: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("desktop:updater-install"),
  close: (): Promise<void> => ipcRenderer.invoke("desktop:updater-close"),
  onState: (cb: (state: UpdaterState) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: UpdaterState) => {
      cb(state);
    };
    ipcRenderer.on("desktop:updater-state", listener);
    return () => {
      ipcRenderer.removeListener("desktop:updater-state", listener);
    };
  },
});