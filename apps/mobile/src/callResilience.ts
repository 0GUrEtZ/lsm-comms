import { AppState, NativeModules, Platform, type AppStateStatus } from "react-native";
import type { Socket } from "socket.io-client";

interface LsmUpdaterNativeModule {
  setKeepScreenOn?: (enabled: boolean) => void;
}

const nativeUpdater = NativeModules.LsmUpdater as LsmUpdaterNativeModule | undefined;

/**
 * Keeps the device screen awake while a call/meeting is active on Android
 * (via WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON in LsmUpdaterModule).
 */
export function setMobileKeepScreenOn(enabled: boolean): void {
  if (Platform.OS !== "android") return;
  try {
    nativeUpdater?.setKeepScreenOn?.(enabled);
  } catch {
    // Ignore on Expo Go or builds without native module
  }
}

/**
 * Subscribes to React Native AppState transitions so that returning to foreground
 * triggers socket reconnection and any call/media recovery callbacks.
 */
export function attachMobileAppStateRecovery(
  socket: Socket | null,
  onForeground?: () => void,
): () => void {
  let prevState: AppStateStatus = AppState.currentState;
  const sub = AppState.addEventListener("change", (nextState: AppStateStatus) => {
    const wasBackground = prevState === "background" || prevState === "inactive";
    prevState = nextState;
    if (wasBackground && nextState === "active") {
      if (socket && !socket.connected) {
        try {
          socket.connect();
        } catch {
          // Ignore reconnect error
        }
      }
      onForeground?.();
    }
  });

  return () => {
    sub.remove();
  };
}
