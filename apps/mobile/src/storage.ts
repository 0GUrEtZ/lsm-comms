import * as SecureStore from "expo-secure-store";

export const DEFAULT_SERVER_URL = "https://comms.countryclub.dev";

const KEY_SERVER_URL = "lsm_comms_server_url";
const KEY_AUTH_TOKEN = "lsm_comms_auth_token";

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
