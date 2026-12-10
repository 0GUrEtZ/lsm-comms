import * as SecureStore from "expo-secure-store";

export const DEFAULT_SERVER_URL = "https://comms.countryclub.dev";

const KEY_SERVER_URL = "lsm_comms_server_url";
const KEY_AUTH_TOKEN = "lsm_comms_auth_token";
const KEY_ACTIVE_CALL_RECOVERY = "lsm_comms_active_call_recovery_v1";
const KEY_NOISE_SUPPRESSION_MODE = "lsm_comms_noise_suppression_mode_v1";
const ACTIVE_CALL_RECOVERY_TTL_MS = 4 * 60 * 60 * 1000;

export type MobileNoiseSuppressionMode = "off" | "standard" | "enhanced";

export const DEFAULT_MOBILE_NOISE_SUPPRESSION_MODE: MobileNoiseSuppressionMode = "standard";

export interface ActiveCallRecoveryState {
  kind: "direct_call" | "meeting";
  callId?: string;
  meetingId: string;
  initialAudio: boolean;
  initialVideo: boolean;
  savedAt: number;
}

const memoryFallback = new Map<string, string>();

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_SERVER_URL;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Поддерживаются только протоколы http:// и https://");
  }
  return parsed.origin;
}

async function readKey(key: string): Promise<string | null> {
  try {
    const val = await SecureStore.getItemAsync(key);
    if (val !== null) return val;
  } catch {
    // Fallback to memory store in restricted environments
  }
  return memoryFallback.get(key) ?? null;
}

async function writeKey(key: string, value: string | null): Promise<void> {
  if (value === null) {
    memoryFallback.delete(key);
    try {
      await SecureStore.deleteItemAsync(key);
    } catch {
      // Ignore
    }
    return;
  }
  memoryFallback.set(key, value);
  try {
    await SecureStore.setItemAsync(key, value);
  } catch {
    // Ignore
  }
}

export async function getStoredServerUrl(): Promise<string> {
  const stored = await readKey(KEY_SERVER_URL);
  if (!stored) return DEFAULT_SERVER_URL;
  try {
    return normalizeServerUrl(stored);
  } catch {
    return DEFAULT_SERVER_URL;
  }
}

export async function saveServerUrl(url: string): Promise<string> {
  const normalized = normalizeServerUrl(url);
  await writeKey(KEY_SERVER_URL, normalized);
  return normalized;
}

export async function getStoredToken(): Promise<string | null> {
  return readKey(KEY_AUTH_TOKEN);
}

export async function saveToken(token: string | null): Promise<void> {
  await writeKey(KEY_AUTH_TOKEN, token);
}

export async function saveActiveCallRecovery(
  state: Omit<ActiveCallRecoveryState, "savedAt">,
): Promise<void> {
  const payload: ActiveCallRecoveryState = {
    ...state,
    savedAt: Date.now(),
  };
  await writeKey(KEY_ACTIVE_CALL_RECOVERY, JSON.stringify(payload));
}

export async function loadActiveCallRecovery(): Promise<ActiveCallRecoveryState | null> {
  const raw = await readKey(KEY_ACTIVE_CALL_RECOVERY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveCallRecoveryState>;
    if (
      !parsed ||
      typeof parsed.savedAt !== "number" ||
      Date.now() - parsed.savedAt > ACTIVE_CALL_RECOVERY_TTL_MS ||
      !parsed.meetingId ||
      (parsed.kind !== "direct_call" && parsed.kind !== "meeting")
    ) {
      await clearActiveCallRecovery();
      return null;
    }
    return {
      kind: parsed.kind,
      callId: typeof parsed.callId === "string" ? parsed.callId : undefined,
      meetingId: parsed.meetingId,
      initialAudio: parsed.initialAudio !== false,
      initialVideo: Boolean(parsed.initialVideo),
      savedAt: parsed.savedAt,
    };
  } catch {
    await clearActiveCallRecovery();
    return null;
  }
}

export async function clearActiveCallRecovery(): Promise<void> {
  await writeKey(KEY_ACTIVE_CALL_RECOVERY, null);
}

export async function getNoiseSuppressionMode(): Promise<MobileNoiseSuppressionMode> {
  const raw = await readKey(KEY_NOISE_SUPPRESSION_MODE);
  if (raw === "off" || raw === "standard" || raw === "enhanced") {
    return raw;
  }
  return DEFAULT_MOBILE_NOISE_SUPPRESSION_MODE;
}

export async function saveNoiseSuppressionMode(
  mode: MobileNoiseSuppressionMode,
): Promise<void> {
  await writeKey(KEY_NOISE_SUPPRESSION_MODE, mode);
}

export function buildMobileAudioCaptureOptions(mode: MobileNoiseSuppressionMode) {
  return {
    echoCancellation: true,
    autoGainControl: true,
    noiseSuppression: mode !== "off",
    voiceIsolation: mode === "enhanced",
  };
}
