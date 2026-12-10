import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalVideoTrack } from "livekit-client";
import {
  BackgroundProcessor,
  type BackgroundProcessorWrapper,
  type SwitchBackgroundProcessorOptions,
  supportsBackgroundProcessors,
} from "@livekit/track-processors";
import {
  DEFAULT_NOISE_SUPPRESSION,
  sanitizeNoiseSuppressionConfig,
  type NoiseSuppressionConfig,
  type NoiseSuppressionMode,
} from "./noiseSuppression";

export {
  DEFAULT_NOISE_SUPPRESSION,
  sanitizeNoiseSuppressionConfig,
  type NoiseSuppressionConfig,
  type NoiseSuppressionMode,
};

export type BackgroundEffectMode = "none" | "blur" | "image";

export interface BackgroundEffectConfig {
  mode: BackgroundEffectMode;
  blurRadius: number;
  imageUrl: string | null;
  presetId: string | null;
}

export interface PreJoinMediaConfig {
  audioEnabled: boolean;
  videoEnabled: boolean;
  audioInputDeviceId: string;
  videoInputDeviceId: string;
  audioOutputDeviceId: string;
  backgroundEffect: BackgroundEffectConfig;
  noiseSuppression: NoiseSuppressionConfig;
}

export interface VirtualBackgroundPreset {
  id: string;
  label: string;
  url: string;
}

export const VIRTUAL_BACKGROUNDS: readonly VirtualBackgroundPreset[] = [
  {
    id: "studio-indigo",
    label: "Индиго студия",
    url: "/backgrounds/studio-indigo.png",
  },
  {
    id: "office-soft",
    label: "Светлый офис",
    url: "/backgrounds/office-soft.png",
  },
  {
    id: "warm-minimal",
    label: "Минимализм",
    url: "/backgrounds/warm-minimal.png",
  },
  {
    id: "dark-boardroom",
    label: "Переговорная",
    url: "/backgrounds/dark-boardroom.png",
  },
] as const;

export const DEFAULT_BACKGROUND_EFFECT: BackgroundEffectConfig = {
  mode: "none",
  blurRadius: 10,
  imageUrl: null,
  presetId: null,
};

export const DEFAULT_MEDIA_CONFIG: PreJoinMediaConfig = {
  audioEnabled: true,
  videoEnabled: true,
  audioInputDeviceId: "",
  videoInputDeviceId: "",
  audioOutputDeviceId: "",
  backgroundEffect: { ...DEFAULT_BACKGROUND_EFFECT },
  noiseSuppression: { ...DEFAULT_NOISE_SUPPRESSION },
};

const STORAGE_KEY = "lsm_comms_media_prefs";
const MAX_PERSISTED_DATA_URL_LENGTH = 256 * 1024;

const MEDIAPIPE_ASSET_PATHS = {
  tasksVisionFileSet: "/mediapipe/wasm",
  modelAssetPath: "/mediapipe/selfie_segmenter.tflite",
} as const;

function sanitizeBackgroundEffect(
  raw: Partial<BackgroundEffectConfig> | null | undefined,
  forPersistence: boolean,
): BackgroundEffectConfig {
  const mode: BackgroundEffectMode =
    raw?.mode === "blur" || raw?.mode === "image" || raw?.mode === "none"
      ? raw.mode
      : "none";
  const blurRadius =
    typeof raw?.blurRadius === "number" && Number.isFinite(raw.blurRadius) && raw.blurRadius > 0
      ? Math.min(40, Math.max(2, Math.round(raw.blurRadius)))
      : 10;
  const imageUrl = typeof raw?.imageUrl === "string" && raw.imageUrl.trim() ? raw.imageUrl : null;
  const presetId = typeof raw?.presetId === "string" && raw.presetId.trim() ? raw.presetId : null;

  if (mode === "image") {
    if (!imageUrl) {
      return { mode: "none", blurRadius, imageUrl: null, presetId: null };
    }
    if (
      imageUrl.startsWith("blob:") ||
      (forPersistence &&
        imageUrl.startsWith("data:") &&
        imageUrl.length > MAX_PERSISTED_DATA_URL_LENGTH)
    ) {
      return { mode: "none", blurRadius, imageUrl: null, presetId: null };
    }
    return { mode: "image", blurRadius, imageUrl, presetId };
  }

  if (mode === "blur") {
    return { mode: "blur", blurRadius, imageUrl: null, presetId: null };
  }

  return { mode: "none", blurRadius, imageUrl: null, presetId: null };
}

export function loadSavedMediaConfig(): PreJoinMediaConfig {
  if (typeof window === "undefined") {
    return {
      ...DEFAULT_MEDIA_CONFIG,
      backgroundEffect: { ...DEFAULT_BACKGROUND_EFFECT },
      noiseSuppression: { ...DEFAULT_NOISE_SUPPRESSION },
    };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        ...DEFAULT_MEDIA_CONFIG,
        backgroundEffect: { ...DEFAULT_BACKGROUND_EFFECT },
        noiseSuppression: { ...DEFAULT_NOISE_SUPPRESSION },
      };
    }
    const parsed = JSON.parse(raw) as Partial<PreJoinMediaConfig>;
    return {
      audioEnabled:
        typeof parsed.audioEnabled === "boolean"
          ? parsed.audioEnabled
          : DEFAULT_MEDIA_CONFIG.audioEnabled,
      videoEnabled:
        typeof parsed.videoEnabled === "boolean"
          ? parsed.videoEnabled
          : DEFAULT_MEDIA_CONFIG.videoEnabled,
      audioInputDeviceId:
        typeof parsed.audioInputDeviceId === "string" ? parsed.audioInputDeviceId : "",
      videoInputDeviceId:
        typeof parsed.videoInputDeviceId === "string" ? parsed.videoInputDeviceId : "",
      audioOutputDeviceId:
        typeof parsed.audioOutputDeviceId === "string" ? parsed.audioOutputDeviceId : "",
      backgroundEffect: sanitizeBackgroundEffect(parsed.backgroundEffect, true),
      noiseSuppression: sanitizeNoiseSuppressionConfig(parsed.noiseSuppression),
    };
  } catch {
    return {
      ...DEFAULT_MEDIA_CONFIG,
      backgroundEffect: { ...DEFAULT_BACKGROUND_EFFECT },
      noiseSuppression: { ...DEFAULT_NOISE_SUPPRESSION },
    };
  }
}

export function saveMediaConfig(cfg: PreJoinMediaConfig): void {
  if (typeof window === "undefined") return;
  try {
    const toStore: PreJoinMediaConfig = {
      audioEnabled: Boolean(cfg.audioEnabled),
      videoEnabled: Boolean(cfg.videoEnabled),
      audioInputDeviceId: cfg.audioInputDeviceId || "",
      videoInputDeviceId: cfg.videoInputDeviceId || "",
      audioOutputDeviceId: cfg.audioOutputDeviceId || "",
      backgroundEffect: sanitizeBackgroundEffect(cfg.backgroundEffect, true),
      noiseSuppression: sanitizeNoiseSuppressionConfig(cfg.noiseSuppression),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(toStore));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export interface MediaDevicesState {
  audioInputs: MediaDeviceInfo[];
  videoInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
  supportsSinkId: boolean;
  supportsSelectAudioOutput: boolean;
  refresh: () => Promise<void>;
}

interface MediaDevicesWithSelectAudioOutput extends MediaDevices {
  selectAudioOutput?: (options?: { deviceId?: string }) => Promise<MediaDeviceInfo>;
}

type AudioElementWithOptionalSinkId = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export async function pickBrowserAudioOutput(): Promise<{
  deviceId: string;
  label: string;
} | null> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices) {
    return null;
  }
  const md = navigator.mediaDevices as MediaDevicesWithSelectAudioOutput;
  if (typeof md.selectAudioOutput !== "function") {
    return null;
  }
  try {
    const selected = await md.selectAudioOutput();
    if (!selected?.deviceId) return null;
    return {
      deviceId: selected.deviceId,
      label: selected.label || "Выбранный динамик",
    };
  } catch {
    return null;
  }
}

export function useMediaDevicesList(): MediaDevicesState {
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [videoInputs, setVideoInputs] = useState<MediaDeviceInfo[]>([]);
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);

  const supportsSinkId =
    typeof HTMLMediaElement !== "undefined" &&
    "setSinkId" in HTMLMediaElement.prototype;

  const supportsSelectAudioOutput =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices && "selectAudioOutput" in navigator.mediaDevices);

  const refresh = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const mic: MediaDeviceInfo[] = [];
      const cam: MediaDeviceInfo[] = [];
      const spk: MediaDeviceInfo[] = [];
      for (const dev of list) {
        if (dev.kind === "audioinput") mic.push(dev);
        else if (dev.kind === "videoinput") cam.push(dev);
        else if (dev.kind === "audiooutput") spk.push(dev);
      }
      setAudioInputs(mic);
      setVideoInputs(cam);
      setAudioOutputs(spk);
    } catch {
      // Ignore enumeration errors when permissions are not granted yet.
    }
  }, []);

  useEffect(() => {
    void refresh();
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.addEventListener) {
      return;
    }
    const handleChange = () => {
      void refresh();
    };
    navigator.mediaDevices.addEventListener("devicechange", handleChange);
    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", handleChange);
    };
  }, [refresh]);

  return {
    audioInputs,
    videoInputs,
    audioOutputs,
    supportsSinkId,
    supportsSelectAudioOutput,
    refresh,
  };
}

const ZERO_BARS: number[] = Array.from({ length: 12 }, () => 0);

export interface AudioLevelState {
  level: number;
  bars: number[];
  isSpeaking: boolean;
}

export function useAudioLevel(
  track: MediaStreamTrack | null | undefined,
  enabled: boolean,
): AudioLevelState {
  const [state, setState] = useState<AudioLevelState>({
    level: 0,
    bars: ZERO_BARS,
    isSpeaking: false,
  });

  useEffect(() => {
    if (!enabled || !track || track.readyState === "ended") {
      setState({ level: 0, bars: ZERO_BARS, isSpeaking: false });
      return;
    }

    const AudioCtx =
      typeof window !== "undefined"
        ? window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;

    if (!AudioCtx) {
      setState({ level: 0, bars: ZERO_BARS, isSpeaking: false });
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let audioCtx: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let analyser: AnalyserNode | null = null;

    try {
      audioCtx = new AudioCtx();
      if (audioCtx.state === "suspended") {
        void audioCtx.resume().catch(() => undefined);
      }
      const stream = new MediaStream([track]);
      source = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);

      const timeData = new Uint8Array(analyser.fftSize);
      const freqData = new Uint8Array(analyser.frequencyBinCount);
      let lastUpdate = 0;
      let lastWasZero = true;

      const tick = (now: number) => {
        if (cancelled || !analyser) return;
        rafId = window.requestAnimationFrame(tick);

        // Skip polling while tab is hidden (saves mobile battery & avoids iOS audio throttling)
        if (typeof document !== "undefined" && document.hidden) return;

        // Throttle React state updates to ~15fps to stay lightweight on mobile
        if (now - lastUpdate < 66) return;
        lastUpdate = now;

        const ctxState = audioCtx ? (audioCtx.state as string) : "closed";
        if (audioCtx && (ctxState === "suspended" || ctxState === "interrupted")) {
          void audioCtx.resume().catch(() => undefined);
          return;
        }

        if (track.readyState === "ended") {
          if (!lastWasZero) {
            lastWasZero = true;
            setState({ level: 0, bars: ZERO_BARS, isSpeaking: false });
          }
          return;
        }

        analyser.getByteTimeDomainData(timeData);
        analyser.getByteFrequencyData(freqData);

        let sumSq = 0;
        for (let i = 0; i < timeData.length; i++) {
          const centered = ((timeData[i] ?? 128) - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / timeData.length);
        const level = Math.min(1, rms * 2.4);

        const bars: number[] = [];
        // Voice spectrum sits primarily in the lower 48 bins of a 128-bin FFT
        const usableBins = Math.min(48, freqData.length);
        const binsPerBar = Math.max(1, Math.floor(usableBins / 12));
        let maxBar = 0;
        for (let b = 0; b < 12; b++) {
          let sum = 0;
          const start = b * binsPerBar;
          for (let j = 0; j < binsPerBar; j++) {
            sum += freqData[start + j] ?? 0;
          }
          const avg = sum / binsPerBar / 255;
          const val = Math.min(1, Math.max(0, avg * 1.45));
          if (val > maxBar) maxBar = val;
          bars.push(val);
        }

        const isZeroNow = level < 0.005 && maxBar < 0.01;
        if (isZeroNow && lastWasZero) {
          return;
        }
        lastWasZero = isZeroNow;

        setState({
          level: isZeroNow ? 0 : level,
          bars: isZeroNow ? ZERO_BARS : bars,
          isSpeaking: level > 0.04,
        });
      };

      rafId = window.requestAnimationFrame(tick);
    } catch {
      setState({ level: 0, bars: ZERO_BARS, isSpeaking: false });
    }

    const onTrackEnded = () => {
      cancelled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      setState({ level: 0, bars: ZERO_BARS, isSpeaking: false });
      try {
        source?.disconnect();
        analyser?.disconnect();
        if (audioCtx && audioCtx.state !== "closed") {
          void audioCtx.close().catch(() => undefined);
        }
      } catch {
        // ignore
      }
    };
    track.addEventListener("ended", onTrackEnded);

    return () => {
      track.removeEventListener("ended", onTrackEnded);
      cancelled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      try {
        source?.disconnect();
      } catch {
        // ignore
      }
      try {
        analyser?.disconnect();
      } catch {
        // ignore
      }
      if (audioCtx && audioCtx.state !== "closed") {
        void audioCtx.close().catch(() => undefined);
      }
    };
  }, [track, enabled]);

  return state;
}

function buildTwoToneWavBlob(): Blob {
  const sampleRate = 44100;
  const durationSec = 0.45;
  const numSamples = Math.floor(sampleRate * durationSec);
  const numChannels = 1;
  const bytesPerSample = 2;
  const dataSize = numSamples * numChannels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;

    // First chime note: 440Hz from 0.00s to 0.24s
    if (t < 0.24) {
      const env = Math.min(1, t / 0.015) * Math.max(0, 1 - (t / 0.24) * 0.85);
      sample += Math.sin(2 * Math.PI * 440 * t) * env * 0.28;
    }
    // Second chime note: 660Hz from 0.17s to 0.45s
    if (t >= 0.17) {
      const t2 = t - 0.17;
      const env2 = Math.min(1, t2 / 0.015) * Math.max(0, 1 - t2 / 0.28);
      sample += Math.sin(2 * Math.PI * 660 * t2) * env2 * 0.28;
    }

    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(offset, Math.round(clamped * 32767), true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

export async function playSpeakerTestTone(audioOutputDeviceId?: string): Promise<void> {
  if (typeof window === "undefined") return;
  const blob = buildTwoToneWavBlob();
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url) as AudioElementWithOptionalSinkId;
  audio.volume = 0.85;

  const cleanup = () => {
    URL.revokeObjectURL(url);
  };

  try {
    if (audioOutputDeviceId && typeof audio.setSinkId === "function") {
      try {
        await audio.setSinkId(audioOutputDeviceId);
      } catch {
        // Fall back to default audio output if device is unavailable.
      }
    }

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        cleanup();
        resolve();
      }, 1500);

      audio.onended = () => {
        window.clearTimeout(timer);
        cleanup();
        resolve();
      };
      audio.onerror = () => {
        window.clearTimeout(timer);
        cleanup();
        reject(new Error("Не удалось воспроизвести тестовый звук"));
      };

      void audio.play().catch((err) => {
        window.clearTimeout(timer);
        cleanup();
        reject(err);
      });
    });
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function readImageFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const maxW = 1280;
        const maxH = 720;
        const srcW = img.naturalWidth || img.width || maxW;
        const srcH = img.naturalHeight || img.height || maxH;
        const scale = Math.min(1, maxW / srcW, maxH / srcH);
        const targetW = Math.max(1, Math.round(srcW * scale));
        const targetH = Math.max(1, Math.round(srcH * scale));

        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("Не удалось обработать изображение в браузере"));
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        URL.revokeObjectURL(objectUrl);
        resolve(canvas.toDataURL("image/jpeg", 0.88));
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        reject(err instanceof Error ? err : new Error("Ошибка обработки изображения"));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Не удалось прочитать файл изображения"));
    };
    img.src = objectUrl;
  });
}

export interface BackgroundEffectApplyResult {
  warning: string | null;
}

export interface BackgroundEffectController {
  track: LocalVideoTrack | null;
  processor: BackgroundProcessorWrapper | null;
}

function buildSwitchOptions(effect: BackgroundEffectConfig): SwitchBackgroundProcessorOptions {
  if (effect.mode === "blur") {
    return {
      mode: "background-blur",
      blurRadius: Math.max(2, Math.round(effect.blurRadius || 10)),
    };
  }
  if (effect.mode === "image" && effect.imageUrl) {
    return {
      mode: "virtual-background",
      imagePath: effect.imageUrl,
    };
  }
  return { mode: "disabled" };
}

export async function applyBackgroundEffect(
  track: LocalVideoTrack | null | undefined,
  effect: BackgroundEffectConfig,
  controllerRef: { current: BackgroundEffectController },
): Promise<BackgroundEffectApplyResult> {
  if (!track) {
    return { warning: null };
  }

  const state = controllerRef.current;

  // If the LocalVideoTrack instance changed, discard previous processor binding
  if (state.track && state.track !== track) {
    try {
      await state.track.stopProcessor();
    } catch {
      // Ignore cleanup errors on already-stopped tracks
    }
    state.track = null;
    state.processor = null;
  }

  if (effect.mode === "none") {
    if (state.processor && state.track === track) {
      try {
        await state.processor.switchTo({ mode: "disabled" });
      } catch {
        // Fallback: try stopping processor directly
        try {
          await track.stopProcessor();
        } catch {
          // ignore
        }
        state.track = null;
        state.processor = null;
      }
    }
    return { warning: null };
  }

  if (effect.mode === "image" && !effect.imageUrl) {
    return { warning: "Выберите изображение для виртуального фона." };
  }

  let supported = false;
  try {
    supported = supportsBackgroundProcessors();
  } catch {
    supported = false;
  }

  if (!supported) {
    return {
      warning:
        "Эффекты фона не поддерживаются в этом браузере. Камера продолжит работать без фона.",
    };
  }

  const switchOpts = buildSwitchOptions(effect);

  try {
    if (state.processor && state.track === track) {
      await state.processor.switchTo(switchOpts);
      return { warning: null };
    }

    const processor = BackgroundProcessor({
      ...switchOpts,
      assetPaths: { ...MEDIAPIPE_ASSET_PATHS },
    });
    await track.setProcessor(processor);
    state.track = track;
    state.processor = processor;
    return { warning: null };
  } catch (err) {
    state.track = null;
    state.processor = null;
    try {
      await track.stopProcessor();
    } catch {
      // ignore
    }
    const detail = err instanceof Error ? err.message : "";
    return {
      warning: detail
        ? `Не удалось применить эффект фона (${detail}). Камера работает в обычном режиме.`
        : "Не удалось применить эффект фона (проверьте WebGL). Камера работает в обычном режиме.",
    };
  }
}

export class BackgroundEffectManager {
  private readonly controllerRef: { current: BackgroundEffectController } = {
    current: { track: null, processor: null },
  };
  private pendingChain: Promise<unknown> = Promise.resolve();

  apply(
    track: LocalVideoTrack | null | undefined,
    effect: BackgroundEffectConfig,
  ): Promise<BackgroundEffectApplyResult> {
    const task = this.pendingChain.then(
      () => applyBackgroundEffect(track, effect, this.controllerRef),
      () => applyBackgroundEffect(track, effect, this.controllerRef),
    );
    this.pendingChain = task.catch(() => undefined);
    return task;
  }

  dispose(): Promise<void> {
    const task = this.pendingChain.then(
      async () => {
        const { track } = this.controllerRef.current;
        this.controllerRef.current = { track: null, processor: null };
        if (track) {
          try {
            await track.stopProcessor();
          } catch {
            // ignore
          }
        }
      },
      async () => {
        const { track } = this.controllerRef.current;
        this.controllerRef.current = { track: null, processor: null };
        if (track) {
          try {
            await track.stopProcessor();
          } catch {
            // ignore
          }
        }
      },
    );
    this.pendingChain = task.catch(() => undefined);
    return task;
  }
}

export function useBackgroundEffectManager(): BackgroundEffectManager {
  const ref = useRef<BackgroundEffectManager | null>(null);
  if (!ref.current) {
    ref.current = new BackgroundEffectManager();
  }
  return ref.current;
}
