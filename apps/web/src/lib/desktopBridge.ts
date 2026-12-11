export interface LsmDesktopInfo {
  version: string;
  platform: string;
  serverUrl: string;
}

export interface LsmDesktopBridge {
  isDesktop: true;
  platform: string;
  version: string;
  getInfo: () => Promise<LsmDesktopInfo>;
  setUnreadCount: (count: number) => void;
  notifyIncomingCall: (payload: {
    callId: string;
    callerName: string;
    withVideo: boolean;
    callKind?: "direct_call" | "meeting";
    conversationTitle?: string;
  }) => void;
  notifyMessage: (payload: {
    title: string;
    body: string;
    conversationId: string;
  }) => void;
  openServerSettings: () => void;
  checkForUpdates?: () => Promise<unknown>;
  openUpdater?: () => void;
  setCallActive?: (active: boolean) => void;
  setTheme?: (theme: "dark" | "light") => void;
  dismissIncomingCall?: () => void;
  onOpenConversation?: (cb: (conversationId: string) => void) => () => void;
  onSystemResumed?: (cb: () => void) => () => void;
}

export type DesktopBridge = LsmDesktopBridge;

declare global {
  interface Window {
    lsmDesktop?: LsmDesktopBridge;
  }
}

export function getDesktopBridge(): LsmDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return window.lsmDesktop;
}
