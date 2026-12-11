import { io, type Socket } from "socket.io-client";
import {
  AudioPresets,
  DisconnectReason,
  Track,
  createLocalAudioTrack,
  createLocalVideoTrack,
  type AudioCaptureOptions,
  type LocalTrackPublication,
  type ReconnectContext,
  type ReconnectPolicy,
  type Room,
  type RoomConnectOptions,
  type RoomOptions,
  type VideoCaptureOptions,
} from "livekit-client";
import type { ClientToServerEvents, ServerToClientEvents } from "@lsm/shared";
import { getDesktopBridge } from "./desktopBridge";
import type { PreJoinMediaConfig } from "./mediaStudio";
import {
  buildAudioCaptureOptions,
  DEFAULT_NOISE_SUPPRESSION,
  type NoiseSuppressionConfig,
} from "./noiseSuppression";

const ACTIVE_CALL_RECOVERY_KEY = "lsm_comms_active_call_recovery_v1";
const ACTIVE_CALL_RECOVERY_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

export interface ActiveCallRecoveryRecord {
  kind: "direct_call" | "meeting" | "guest_meeting";
  callId?: string;
  meetingId: string;
  guestChatToken?: string;
  mediaConfig: PreJoinMediaConfig;
  savedAt: number;
}

export function saveActiveCallRecovery(record: Omit<ActiveCallRecoveryRecord, "savedAt">): void {
  if (typeof window === "undefined") return;
  try {
    const payload: ActiveCallRecoveryRecord = {
      ...record,
      savedAt: Date.now(),
    };
    window.sessionStorage.setItem(ACTIVE_CALL_RECOVERY_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

export function loadActiveCallRecovery(): ActiveCallRecoveryRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_CALL_RECOVERY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ActiveCallRecoveryRecord>;
    if (
      !parsed ||
      typeof parsed.meetingId !== "string" ||
      !parsed.meetingId ||
      typeof parsed.savedAt !== "number" ||
      Date.now() - parsed.savedAt > ACTIVE_CALL_RECOVERY_TTL_MS
    ) {
      window.sessionStorage.removeItem(ACTIVE_CALL_RECOVERY_KEY);
      return null;
    }
    if (
      parsed.kind !== "direct_call" &&
      parsed.kind !== "meeting" &&
      parsed.kind !== "guest_meeting"
    ) {
      window.sessionStorage.removeItem(ACTIVE_CALL_RECOVERY_KEY);
      return null;
    }
    return parsed as ActiveCallRecoveryRecord;
  } catch {
    return null;
  }
}

export function clearActiveCallRecovery(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(ACTIVE_CALL_RECOVERY_KEY);
  } catch {
    // ignore
  }
}

/**
 * Custom LiveKit ReconnectPolicy tuned for mobile networks (LTE/5G/Wi-Fi handoff).
 * Retries quickly on brief drops (~40s window) before handing over to our outer
 * session recovery manager which refreshes the LiveKit JWT and reconnects cleanly.
 */
const INTERNAL_RETRY_DELAYS_MS = [
  150, 400, 800, 1200, 1800, 2500, 3500, 4500, 5000, 5000, 5000, 6000,
] as const;

export class MobileResilientReconnectPolicy implements ReconnectPolicy {
  nextRetryDelayInMs(context: ReconnectContext): number | null {
    if (context.retryCount >= INTERNAL_RETRY_DELAYS_MS.length) {
      return null;
    }
    const base = INTERNAL_RETRY_DELAYS_MS[context.retryCount] ?? 5000;
    // Small jitter (+/- 25%) to avoid thundering herd while keeping retries brisk
    const jitter = 0.75 + Math.random() * 0.5;
    return Math.round(base * jitter);
  }
}

export function createMobileRoomOptions(
  noiseSuppression: NoiseSuppressionConfig = DEFAULT_NOISE_SUPPRESSION,
): RoomOptions {
  return {
    singlePeerConnection: false,
    adaptiveStream: true,
    dynacast: true,
    stopLocalTrackOnUnpublish: true,
    // CRITICAL FOR MOBILE WEB:
    // Safari/Chrome fire `pagehide` when briefly switching apps or pulling down
    // notifications. Leaving this `true` causes livekit-client to permanently
    // disconnect the room with CLIENT_INITIATED. We manage disconnect explicitly
    // on user leave and React unmount instead.
    disconnectOnPageLeave: false,
    reconnectPolicy: new MobileResilientReconnectPolicy(),
    audioCaptureDefaults: buildAudioCaptureOptions(noiseSuppression),
    publishDefaults: {
      audioPreset: AudioPresets.speech,
      dtx: true,
      red: true,
      stopMicTrackOnMute: false,
      videoCodec: "vp8",
      simulcast: true,
      screenShareSimulcastLayers: [],
    },
  };
}

export const MOBILE_CONNECT_OPTIONS: RoomConnectOptions = {
  autoSubscribe: true,
  maxRetries: 5,
  peerConnectionTimeout: 25_000,
  websocketTimeout: 20_000,
};

export const OUTER_RECONNECT_DELAYS_MS = [1000, 2000, 3500, 5000, 8000, 12000, 15000] as const;

export function getOuterReconnectDelayMs(attempt: number): number {
  const idx = Math.min(Math.max(0, attempt), OUTER_RECONNECT_DELAYS_MS.length - 1);
  const base = OUTER_RECONNECT_DELAYS_MS[idx] ?? 15000;
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

export interface DisconnectClassification {
  fatal: boolean;
  duplicateIdentity: boolean;
  message: string | null;
}

export function classifyDisconnectReason(
  reason: DisconnectReason | undefined,
  wasIntentionalLeave: boolean,
): DisconnectClassification {
  if (wasIntentionalLeave) {
    return { fatal: true, duplicateIdentity: false, message: null };
  }
  switch (reason) {
    case DisconnectReason.PARTICIPANT_REMOVED:
      return {
        fatal: true,
        duplicateIdentity: false,
        message: "Вы были удалены из встречи организатором.",
      };
    case DisconnectReason.ROOM_DELETED:
    case DisconnectReason.ROOM_CLOSED:
      return {
        fatal: true,
        duplicateIdentity: false,
        message: "Встреча завершена.",
      };
    case DisconnectReason.DUPLICATE_IDENTITY:
      return {
        fatal: true,
        duplicateIdentity: true,
        message: "Вы подключились к этому звонку с другого устройства или вкладки.",
      };
    default:
      return { fatal: false, duplicateIdentity: false, message: null };
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timerId: number | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = window.setTimeout(() => {
      const err = new Error(`Превышено время ожидания операции (${label})`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function isDeviceConstraintOrTransientError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  return (
    name === "OverconstrainedError" ||
    name === "NotFoundError" ||
    name === "NotReadableError" ||
    name === "AbortError" ||
    name === "TimeoutError" ||
    name === "TrackStartError"
  );
}

function isTransientHardwareBusyError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  return name === "NotReadableError" || name === "AbortError" || name === "TrackStartError";
}

export function isLocalAudioTrackHealthy(pub: LocalTrackPublication | undefined): boolean {
  if (!pub || pub.isMuted || !pub.track || pub.track.isStopped) return false;
  const mst = pub.track.mediaStreamTrack;
  if (!mst) return false;
  return mst.readyState === "live" && mst.enabled;
}

export function isLocalVideoTrackHealthy(pub: LocalTrackPublication | undefined): boolean {
  if (!pub || pub.isMuted || !pub.track || pub.track.isStopped) return false;
  const mst = pub.track.mediaStreamTrack;
  if (!mst) return false;
  return mst.readyState === "live" && mst.enabled;
}

async function cleanupBrokenPublication(
  room: Room,
  pub: LocalTrackPublication | undefined,
  timeoutMs: number,
): Promise<void> {
  if (!pub?.track) return;
  try {
    await withTimeout(room.localParticipant.unpublishTrack(pub.track, true), timeoutMs, "unpublish");
  } catch {
    // ignore unpublish errors on stale tracks
  }
  try {
    pub.track.stop();
  } catch {
    // ignore
  }
}

export interface ResilientMediaResult {
  clearedStaleDeviceId: boolean;
  recreated: boolean;
}

/**
 * Enables the local microphone reliably across mobile Safari / Android Chrome edge cases:
 * - Cleans up dead/ended/OS-revoked tracks before enabling (fixes LiveKit's `if (!isMuted) return` no-op).
 * - Automatically falls back to default microphone if a saved `deviceId` became stale (BT disconnect / Safari rotation).
 * - Retries once after a brief delay on transient `NotReadableError` (post-GSM-call / background contention).
 * - Force-recreates and publishes a fresh `LocalAudioTrack` if `setMicrophoneEnabled(true)` leaves an unhealthy track.
 * - Guards every step with a timeout so the mic button can never hang permanently.
 */
export async function enableMicrophoneResilient(
  room: Room,
  opts: {
    deviceId?: string;
    noiseSuppression?: NoiseSuppressionConfig;
    forceRecreate?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<ResilientMediaResult> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  let clearedStaleDeviceId = false;
  let recreated = false;

  const existingPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
  const existingHealthy = isLocalAudioTrackHealthy(existingPub);

  if (existingHealthy && !opts.forceRecreate) {
    return { clearedStaleDeviceId: false, recreated: false };
  }

  // If a publication exists but its underlying track ended/stopped or forceRecreate was requested,
  // tear it down first so LiveKit won't try to unmute a zombie track.
  const existingEndedOrBroken =
    Boolean(existingPub) &&
    (opts.forceRecreate ||
      !existingPub!.track ||
      existingPub!.track.isStopped ||
      existingPub!.track.mediaStreamTrack?.readyState === "ended" ||
      (!existingPub!.isMuted && !existingHealthy));

  if (existingEndedOrBroken) {
    recreated = true;
    await cleanupBrokenPublication(room, existingPub, 4_000);
  }

  const buildCaptureOpts = (deviceId?: string): AudioCaptureOptions =>
    buildAudioCaptureOptions(opts.noiseSuppression ?? DEFAULT_NOISE_SUPPRESSION, deviceId);

  const attemptEnable = async (deviceId?: string): Promise<void> => {
    await withTimeout(
      room.localParticipant.setMicrophoneEnabled(true, buildCaptureOpts(deviceId), {
        audioPreset: AudioPresets.speech,
        dtx: true,
        red: true,
        stopMicTrackOnMute: false,
      }),
      timeoutMs,
      "mic-enable",
    );
  };

  let lastErr: unknown = null;
  let succeeded = false;

  try {
    await attemptEnable(opts.deviceId || undefined);
    succeeded = true;
  } catch (err) {
    lastErr = err;
    // 1. If a specific deviceId failed, immediately retry with default device
    if (opts.deviceId && isDeviceConstraintOrTransientError(err)) {
      clearedStaleDeviceId = true;
      await cleanupBrokenPublication(
        room,
        room.localParticipant.getTrackPublication(Track.Source.Microphone),
        3_000,
      );
      try {
        await attemptEnable(undefined);
        succeeded = true;
        lastErr = null;
      } catch (fallbackErr) {
        lastErr = fallbackErr;
      }
    }

    // 2. Transient hardware busy (e.g. returning from phone call / background on mobile): wait & retry once
    if (!succeeded && isTransientHardwareBusyError(lastErr)) {
      await sleep(400);
      await cleanupBrokenPublication(
        room,
        room.localParticipant.getTrackPublication(Track.Source.Microphone),
        3_000,
      );
      try {
        await attemptEnable(clearedStaleDeviceId ? undefined : opts.deviceId || undefined);
        succeeded = true;
        lastErr = null;
      } catch (retryErr) {
        lastErr = retryErr;
      }
    }
  }

  // Verify the resulting publication is actually live and unmuted; if not, force-create & publish fresh track
  const postPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
  if (!succeeded || !isLocalAudioTrackHealthy(postPub)) {
    // If permission was explicitly denied, don't retry with another getUserMedia prompt
    if (lastErr instanceof Error && lastErr.name === "NotAllowedError") {
      throw lastErr;
    }

    recreated = true;
    await cleanupBrokenPublication(room, postPub, 4_000);

    const freshTrack = await withTimeout(
      createLocalAudioTrack(buildCaptureOpts(undefined)),
      timeoutMs,
      "mic-recreate",
    );

    if (opts.deviceId) {
      clearedStaleDeviceId = true;
    }

    try {
      await withTimeout(
        room.localParticipant.publishTrack(freshTrack, {
          source: Track.Source.Microphone,
          audioPreset: AudioPresets.speech,
          dtx: true,
          red: true,
          stopMicTrackOnMute: false,
        }),
        timeoutMs,
        "mic-publish",
      );
    } catch (pubErr) {
      try {
        freshTrack.stop();
      } catch {
        // ignore
      }
      throw pubErr;
    }
  }

  return { clearedStaleDeviceId, recreated };
}

export async function disableMicrophoneResilient(room: Room, timeoutMs = 8_000): Promise<void> {
  try {
    await withTimeout(room.localParticipant.setMicrophoneEnabled(false), timeoutMs, "mic-disable");
  } catch {
    const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    if (pub?.track) {
      try {
        await pub.mute();
      } catch {
        await cleanupBrokenPublication(room, pub, 3_000);
      }
    }
  }
}

export async function enableCameraResilient(
  room: Room,
  opts: {
    deviceId?: string;
    forceRecreate?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<ResilientMediaResult> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  let clearedStaleDeviceId = false;
  let recreated = false;

  const existingPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
  const existingHealthy = isLocalVideoTrackHealthy(existingPub);

  if (existingHealthy && !opts.forceRecreate) {
    return { clearedStaleDeviceId: false, recreated: false };
  }

  const existingEndedOrBroken =
    Boolean(existingPub) &&
    (opts.forceRecreate ||
      !existingPub!.track ||
      existingPub!.track.isStopped ||
      existingPub!.track.mediaStreamTrack?.readyState === "ended" ||
      (!existingPub!.isMuted && !existingHealthy));

  if (existingEndedOrBroken) {
    recreated = true;
    await cleanupBrokenPublication(room, existingPub, 4_000);
  }

  const buildCaptureOpts = (deviceId?: string): VideoCaptureOptions | undefined =>
    deviceId ? { deviceId } : undefined;

  let lastErr: unknown = null;
  let succeeded = false;

  try {
    await withTimeout(
      room.localParticipant.setCameraEnabled(true, buildCaptureOpts(opts.deviceId || undefined)),
      timeoutMs,
      "cam-enable",
    );
    succeeded = true;
  } catch (err) {
    lastErr = err;
    if (opts.deviceId && isDeviceConstraintOrTransientError(err)) {
      clearedStaleDeviceId = true;
      await cleanupBrokenPublication(
        room,
        room.localParticipant.getTrackPublication(Track.Source.Camera),
        3_000,
      );
      try {
        await withTimeout(room.localParticipant.setCameraEnabled(true), timeoutMs, "cam-fallback");
        succeeded = true;
        lastErr = null;
      } catch (fallbackErr) {
        lastErr = fallbackErr;
      }
    }
  }

  const postPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
  if (!succeeded || !isLocalVideoTrackHealthy(postPub)) {
    if (lastErr instanceof Error && lastErr.name === "NotAllowedError") {
      throw lastErr;
    }

    recreated = true;
    await cleanupBrokenPublication(room, postPub, 4_000);

    const freshTrack = await withTimeout(createLocalVideoTrack(), timeoutMs, "cam-recreate");
    if (opts.deviceId) {
      clearedStaleDeviceId = true;
    }
    try {
      await withTimeout(
        room.localParticipant.publishTrack(freshTrack, {
          source: Track.Source.Camera,
          videoCodec: "vp8",
          simulcast: true,
        }),
        timeoutMs,
        "cam-publish",
      );
    } catch (pubErr) {
      try {
        freshTrack.stop();
      } catch {
        // ignore
      }
      throw pubErr;
    }
  }

  return { clearedStaleDeviceId, recreated };
}

export async function disableCameraResilient(room: Room, timeoutMs = 8_000): Promise<void> {
  try {
    await withTimeout(room.localParticipant.setCameraEnabled(false), timeoutMs, "cam-disable");
  } catch {
    const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    if (pub?.track) {
      await cleanupBrokenPublication(room, pub, 3_000);
    }
  }
}

export function createResilientSocket(
  auth: Record<string, string>,
): Socket<ServerToClientEvents, ClientToServerEvents> {
  const socket = io("/", {
    auth,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10_000,
    randomizationFactor: 0.4,
    timeout: 15_000,
  });

  socket.on("connect_error", (err) => {
    const msg = err?.message ?? "";
    if (msg === "Invalid token" || msg === "Unauthorized" || msg === "Invalid lobby token") {
      // Stop infinite reconnect loop on rejected credentials
      socket.io.opts.reconnection = false;
      socket.disconnect();
    }
  });

  return socket;
}

/**
 * Nudges Socket.IO to immediately reconnect when a mobile device returns
 * from background or regains network connectivity, instead of waiting for
 * pingTimeout to expire on a half-open TCP socket.
 */
export function attachSocketLifecycleRecovery(
  socket: Socket<ServerToClientEvents, ClientToServerEvents>,
  onForegroundOrOnline?: () => void,
): () => void {
  const nudge = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (!socket.connected && socket.io.opts.reconnection !== false) {
      try {
        socket.connect();
      } catch {
        // ignore
      }
    }
    onForegroundOrOnline?.();
  };

  const handleVisibility = () => {
    if (document.visibilityState === "visible") {
      nudge();
    }
  };

  window.addEventListener("online", nudge);
  window.addEventListener("pageshow", nudge);
  document.addEventListener("visibilitychange", handleVisibility);

  const netConn = (
    navigator as Navigator & {
      connection?: EventTarget;
    }
  ).connection;
  netConn?.addEventListener?.("change", nudge);
  const detachSystemResumed = getDesktopBridge()?.onSystemResumed?.(nudge);

  return () => {
    window.removeEventListener("online", nudge);
    window.removeEventListener("pageshow", nudge);
    document.removeEventListener("visibilitychange", handleVisibility);
    netConn?.removeEventListener?.("change", nudge);
    detachSystemResumed?.();
  };
}
