import { requireOptionalNativeModule } from "expo";
import { DisconnectReason } from "livekit-client";
import { AppState, NativeModules, type AppStateStatus } from "react-native";
import type { Socket } from "socket.io-client";

interface LsmUpdaterNativeModule {
  setKeepScreenOn?: (enabled: boolean) => void;
}

interface ExpoKeepAwakeNativeModule {
  activate?: (tag: string) => Promise<void> | void;
  deactivate?: (tag: string) => Promise<void> | void;
}

const KEEP_AWAKE_TAG = "lsm-comms-active-call";
const nativeUpdater = NativeModules.LsmUpdater as LsmUpdaterNativeModule | undefined;

function getOptionalKeepAwake(): ExpoKeepAwakeNativeModule | null {
  try {
    return requireOptionalNativeModule<ExpoKeepAwakeNativeModule>("ExpoKeepAwake");
  } catch {
    return null;
  }
}

/**
 * Keeps the device screen awake while a call/meeting is active on Android
 * (via WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON in LsmUpdaterModule)
 * and on iOS / Expo Go when ExpoKeepAwake or native keep-screen-on support is available.
 */
export function setMobileKeepScreenOn(enabled: boolean): void {
  try {
    nativeUpdater?.setKeepScreenOn?.(enabled);
  } catch {
    // Ignore on Expo Go or builds without LsmUpdater native module
  }

  const expoKeepAwake = getOptionalKeepAwake();
  if (expoKeepAwake) {
    try {
      const result = enabled
        ? expoKeepAwake.activate?.(KEEP_AWAKE_TAG)
        : expoKeepAwake.deactivate?.(KEEP_AWAKE_TAG);
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Ignore if native keep-awake is unavailable on current build
    }
  }
}

export interface MobileDisconnectClassification {
  fatal: boolean;
  duplicateIdentity: boolean;
  userInitiated: boolean;
  message: string | null;
}

/**
 * Classifies LiveKit disconnect reasons so kick, room deletion/close,
 * duplicate identity, and user-initiated leaves exit cleanly without reconnect wars.
 */
export function classifyMobileDisconnectReason(
  reason: DisconnectReason | undefined,
  wasIntentionalLeave: boolean,
): MobileDisconnectClassification {
  if (wasIntentionalLeave || reason === DisconnectReason.CLIENT_INITIATED) {
    return {
      fatal: true,
      duplicateIdentity: false,
      userInitiated: true,
      message: null,
    };
  }

  switch (reason) {
    case DisconnectReason.PARTICIPANT_REMOVED:
      return {
        fatal: true,
        duplicateIdentity: false,
        userInitiated: false,
        message: "Вы были удалены из встречи организатором.",
      };
    case DisconnectReason.ROOM_DELETED:
    case DisconnectReason.ROOM_CLOSED:
      return {
        fatal: true,
        duplicateIdentity: false,
        userInitiated: false,
        message: "Встреча завершена.",
      };
    case DisconnectReason.DUPLICATE_IDENTITY:
      return {
        fatal: true,
        duplicateIdentity: true,
        userInitiated: false,
        message: "Вы подключились к этому звонку с другого устройства.",
      };
    default:
      return {
        fatal: false,
        duplicateIdentity: false,
        userInitiated: false,
        message: null,
      };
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
      if (socket && !socket.connected && socket.io.opts.reconnection !== false) {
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
