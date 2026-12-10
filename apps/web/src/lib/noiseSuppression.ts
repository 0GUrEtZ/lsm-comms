import type {
  AudioCaptureOptions,
  AudioProcessorOptions,
  LocalAudioTrack,
  Track,
  TrackProcessor,
} from "livekit-client";
import { loadRnnoise, RnnoiseWorkletNode } from "@sapphi-red/web-noise-suppressor";

export type NoiseSuppressionMode = "off" | "standard" | "enhanced";

export interface NoiseSuppressionConfig {
  mode: NoiseSuppressionMode;
  /** Интенсивность нейросетевого шумодава RNNoise в режиме "enhanced" (0..100, wet/dry mix). */
  strength: number;
}

export const DEFAULT_NOISE_SUPPRESSION: NoiseSuppressionConfig = {
  mode: "standard",
  strength: 85,
};

export const RNNOISE_ASSET_URLS = {
  wasmUrl: "/rnnoise/rnnoise.wasm",
  simdWasmUrl: "/rnnoise/rnnoise_simd.wasm",
  workletUrl: "/rnnoise/workletProcessor.js",
} as const;

export function sanitizeNoiseSuppressionConfig(
  raw: Partial<NoiseSuppressionConfig> | null | undefined,
): NoiseSuppressionConfig {
  const mode: NoiseSuppressionMode =
    raw?.mode === "off" || raw?.mode === "standard" || raw?.mode === "enhanced"
      ? raw.mode
      : DEFAULT_NOISE_SUPPRESSION.mode;
  const strength =
    typeof raw?.strength === "number" && Number.isFinite(raw.strength)
      ? Math.min(100, Math.max(0, Math.round(raw.strength)))
      : DEFAULT_NOISE_SUPPRESSION.strength;
  return { mode, strength };
}

export function buildAudioCaptureOptions(
  noiseSuppression: NoiseSuppressionConfig = DEFAULT_NOISE_SUPPRESSION,
  deviceId?: string,
): AudioCaptureOptions {
  const nsEnabled = noiseSuppression.mode !== "off";
  const voiceIsolation = noiseSuppression.mode === "enhanced";
  return {
    echoCancellation: true,
    noiseSuppression: nsEnabled,
    autoGainControl: true,
    voiceIsolation,
    ...(deviceId ? { deviceId } : {}),
  };
}

/**
 * Пробует обновить WebRTC constraints на живом MediaStreamTrack без пересоздания трека.
 */
export async function applyAudioConstraintsToTrack(
  track: MediaStreamTrack | null | undefined,
  config: NoiseSuppressionConfig,
): Promise<boolean> {
  if (!track || track.readyState !== "live" || typeof track.applyConstraints !== "function") {
    return false;
  }
  const nsEnabled = config.mode !== "off";
  const voiceIsolation = config.mode === "enhanced";
  const constraints: MediaTrackConstraints & { voiceIsolation?: boolean } = {
    echoCancellation: true,
    autoGainControl: true,
    noiseSuppression: nsEnabled,
    voiceIsolation,
  };
  try {
    await track.applyConstraints(constraints);
    return true;
  } catch {
    try {
      await track.applyConstraints({
        echoCancellation: true,
        autoGainControl: true,
        noiseSuppression: nsEnabled,
      });
      return true;
    } catch {
      return false;
    }
  }
}

let cachedRnnoiseWasm: Promise<ArrayBuffer> | null = null;

function getRnnoiseWasmBinary(): Promise<ArrayBuffer> {
  if (!cachedRnnoiseWasm) {
    cachedRnnoiseWasm = loadRnnoise({
      url: RNNOISE_ASSET_URLS.wasmUrl,
      simdUrl: RNNOISE_ASSET_URLS.simdWasmUrl,
    }).catch((err) => {
      cachedRnnoiseWasm = null;
      throw err;
    });
  }
  return cachedRnnoiseWasm;
}

const registeredRnnoiseContexts = new WeakMap<BaseAudioContext, Promise<boolean>>();

async function ensureRnnoiseWorkletRegistered(audioContext: BaseAudioContext): Promise<boolean> {
  if (!audioContext.audioWorklet) {
    return false;
  }
  const existing = registeredRnnoiseContexts.get(audioContext);
  if (existing) {
    return existing;
  }
  const registration = audioContext.audioWorklet
    .addModule(RNNOISE_ASSET_URLS.workletUrl)
    .then(() => true)
    .catch(() => false);
  registeredRnnoiseContexts.set(audioContext, registration);
  return registration;
}

export type NoiseSuppressionEngine = "off" | "webrtc" | "rnnoise-wasm" | "webaudio-filters";

/**
 * LiveKit LocalAudioTrack processor на базе FOSS RNNoise WASM (Xiph.org, BSD-3-Clause)
 * с параллельным сфазированным wet/dry-миксом для плавной регулировки интенсивности (0..100%)
 * и саб-низкочастотным high-pass фильтром (75 Гц) без искажения громкости речи.
 */
export class NoiseSuppressionTrackProcessor
  implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions>
{
  name = "lsm-noise-suppression";
  processedTrack?: MediaStreamTrack;
  engine: NoiseSuppressionEngine = "webaudio-filters";

  private strength: number;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private highPassNode: BiquadFilterNode | null = null;
  private rnnoiseNode: RnnoiseWorkletNode | null = null;
  private dryDelayNode: DelayNode | null = null;
  private wetGainNode: GainNode | null = null;
  private dryGainNode: GainNode | null = null;
  private destinationNode: MediaStreamAudioDestinationNode | null = null;

  constructor(strength: number = DEFAULT_NOISE_SUPPRESSION.strength) {
    this.strength = Math.min(100, Math.max(0, Math.round(strength)));
  }

  async init(opts: AudioProcessorOptions): Promise<void> {
    this.teardownGraph();
    this.audioContext = opts.audioContext;

    const ctx = opts.audioContext;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }

    const inputStream = new MediaStream([opts.track]);
    const source = ctx.createMediaStreamSource(inputStream);

    // Срез саб-низкочастотного гула/ветра/50 Гц без влияния на основной тон голоса
    const highPass = ctx.createBiquadFilter();
    highPass.type = "highpass";
    highPass.frequency.value = 75;
    highPass.Q.value = 0.707;

    const destination = ctx.createMediaStreamDestination();

    this.sourceNode = source;
    this.highPassNode = highPass;
    this.destinationNode = destination;

    source.connect(highPass);

    // Пробуем поднять настоящий нейросетевой RNNoise WASM AudioWorklet
    let rnnoiseNode: RnnoiseWorkletNode | null = null;
    try {
      const [workletOk, wasmBinary] = await Promise.all([
        ensureRnnoiseWorkletRegistered(ctx),
        getRnnoiseWasmBinary(),
      ]);
      if (workletOk && wasmBinary.byteLength > 0) {
        // Копируем ArrayBuffer, т.к. AudioWorkletNode переносит (detaches) его в audio thread
        rnnoiseNode = new RnnoiseWorkletNode(ctx, {
          maxChannels: 1,
          wasmBinary: wasmBinary.slice(0),
        });
        this.rnnoiseNode = rnnoiseNode;
        this.engine = "rnnoise-wasm";
      }
    } catch {
      rnnoiseNode = null;
    }

    if (rnnoiseNode) {
      // RNNoise работает фреймами по 480 сэмплов (10 мс при 48 кГц) — компенсируем задержку в dry-ветке
      const dryDelay = ctx.createDelay(0.05);
      dryDelay.delayTime.value = 480 / Math.max(8000, ctx.sampleRate || 48000);

      const wetGain = ctx.createGain();
      const dryGain = ctx.createGain();

      this.dryDelayNode = dryDelay;
      this.wetGainNode = wetGain;
      this.dryGainNode = dryGain;

      this.applyMixGains(ctx.currentTime);

      highPass.connect(rnnoiseNode);
      rnnoiseNode.connect(wetGain);
      wetGain.connect(destination);

      highPass.connect(dryDelay);
      dryDelay.connect(dryGain);
      dryGain.connect(destination);
    } else {
      // Graceful fallback: чистый high-pass фильтр без компрессора
      this.engine = "webaudio-filters";
      highPass.connect(destination);
    }

    this.processedTrack = destination.stream.getAudioTracks()[0];
  }

  async restart(opts: AudioProcessorOptions): Promise<void> {
    await this.init(opts);
  }

  updateStrength(nextStrength: number): void {
    const clamped = Math.min(100, Math.max(0, Math.round(nextStrength)));
    this.strength = clamped;
    if (this.audioContext) {
      this.applyMixGains(this.audioContext.currentTime);
    }
  }

  private applyMixGains(now: number): void {
    const wet = this.strength / 100;
    const dry = 1 - wet;
    if (this.wetGainNode) {
      this.wetGainNode.gain.setTargetAtTime(wet, now, 0.015);
    }
    if (this.dryGainNode) {
      this.dryGainNode.gain.setTargetAtTime(dry, now, 0.015);
    }
  }

  private teardownGraph(): void {
    try {
      this.sourceNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.highPassNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      if (this.rnnoiseNode) {
        this.rnnoiseNode.disconnect();
        this.rnnoiseNode.destroy();
      }
    } catch {
      // ignore
    }
    try {
      this.dryDelayNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.wetGainNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.dryGainNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.processedTrack?.stop();
    } catch {
      // ignore
    }
    this.sourceNode = null;
    this.highPassNode = null;
    this.rnnoiseNode = null;
    this.dryDelayNode = null;
    this.wetGainNode = null;
    this.dryGainNode = null;
    this.destinationNode = null;
    this.processedTrack = undefined;
  }

  async destroy(): Promise<void> {
    this.teardownGraph();
    this.audioContext = null;
  }
}

export interface NoiseSuppressionApplyResult {
  appliedMode: NoiseSuppressionMode;
  engine: NoiseSuppressionEngine;
  warning: string | null;
}

/**
 * Управляет жизненным циклом NoiseSuppressionTrackProcessor на LocalAudioTrack
 * (защита от гонок, бесшовное обновление strength, корректный teardown).
 */
export class NoiseSuppressionManager {
  private processor: NoiseSuppressionTrackProcessor | null = null;
  private boundTrack: LocalAudioTrack | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  apply(
    track: LocalAudioTrack | null | undefined,
    config: NoiseSuppressionConfig,
  ): Promise<NoiseSuppressionApplyResult> {
    const task = this.queue.then(() => this.applyInternal(track, config));
    this.queue = task.catch(() => undefined);
    return task;
  }

  dispose(): Promise<void> {
    const task = this.queue.then(() => this.disposeInternal());
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async applyInternal(
    track: LocalAudioTrack | null | undefined,
    rawConfig: NoiseSuppressionConfig,
  ): Promise<NoiseSuppressionApplyResult> {
    const config = sanitizeNoiseSuppressionConfig(rawConfig);

    if (!track || track.isStopped) {
      await this.disposeInternal();
      return {
        appliedMode: config.mode,
        engine: config.mode === "off" ? "off" : "webrtc",
        warning: null,
      };
    }

    // 1. Обновляем WebRTC constraints на исходном треке (best effort)
    await applyAudioConstraintsToTrack(track.mediaStreamTrack, config);

    // 2. Если режим не "enhanced" — снимаем клиентский процессор
    if (config.mode !== "enhanced") {
      if (this.boundTrack === track && this.processor) {
        try {
          await track.stopProcessor();
        } catch {
          // ignore
        }
        this.processor = null;
        this.boundTrack = null;
      } else if (track.getProcessor()?.name === "lsm-noise-suppression") {
        try {
          await track.stopProcessor();
        } catch {
          // ignore
        }
      }
      return {
        appliedMode: config.mode,
        engine: config.mode === "off" ? "off" : "webrtc",
        warning: null,
      };
    }

    // 3. Режим "enhanced": если процессор уже привязан к этому же треку — обновляем wet/dry на лету
    if (
      this.boundTrack === track &&
      this.processor &&
      track.getProcessor() === this.processor
    ) {
      this.processor.updateStrength(config.strength);
      return {
        appliedMode: "enhanced",
        engine: this.processor.engine,
        warning: null,
      };
    }

    // 4. Иначе ставим новый NoiseSuppressionTrackProcessor (RNNoise WASM) на трек
    if (this.boundTrack && this.boundTrack !== track) {
      await this.disposeInternal();
    }

    const processor = new NoiseSuppressionTrackProcessor(config.strength);
    try {
      await track.setProcessor(processor);
      this.processor = processor;
      this.boundTrack = track;
      return {
        appliedMode: "enhanced",
        engine: processor.engine,
        warning:
          processor.engine === "rnnoise-wasm"
            ? null
            : "Нейросеть RNNoise недоступна в этом браузере — используется базовый фильтр.",
      };
    } catch {
      try {
        await processor.destroy();
      } catch {
        // ignore
      }
      this.processor = null;
      this.boundTrack = null;
      return {
        appliedMode: "standard",
        engine: "webrtc",
        warning:
          "Усиленный шумодав недоступен в этом браузере — используется стандартное шумоподавление.",
      };
    }
  }

  private async disposeInternal(): Promise<void> {
    const track = this.boundTrack;
    const proc = this.processor;
    this.boundTrack = null;
    this.processor = null;

    if (track && !track.isStopped && track.getProcessor() === proc) {
      try {
        await track.stopProcessor();
      } catch {
        // ignore
      }
    } else if (proc) {
      try {
        await proc.destroy();
      } catch {
        // ignore
      }
    }
  }
}
